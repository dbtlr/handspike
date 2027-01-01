import { z } from 'zod';

import type { SourceHost } from './apt-sources.js';

export type Reader = {
  repositories?: SourceHost;
  modified: (file: string) => Promise<number | undefined>;
  read: (args: string[]) => Promise<string | undefined>;
  release: (path: string) => Promise<string | undefined>;
};

export const local: Reader = {
  async modified(path) {
    const file = Bun.file(path);
    return (await file.exists()) && file.size > 0 ? file.lastModified : undefined;
  },
  async read(args) {
    try {
      const child = Bun.spawn(args, {
        cwd: '/',
        env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' },
        stderr: 'ignore',
        stdout: 'pipe',
      });
      const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? output.trimEnd() : undefined;
    } catch {
      return undefined;
    }
  },
  async release(path) {
    return Bun.file(path)
      .text()
      .catch(() => undefined);
  },
};

// Even indextargets may regenerate apt's binary caches when the account can write them.
export const memoryOnly = ['-o', 'Dir::Cache::pkgcache=', '-o', 'Dir::Cache::srcpkgcache='];

const selector = z
  .string()
  .regex(/^[a-z0-9][a-z0-9+.-]+(?::(?!(?:all|native)$)[a-z0-9]+(?:-[a-z0-9]+)*)?$/u)
  .refine((name) => !name.split(':')[1]?.split('-').includes('any'));
const state = z.enum([
  'installed',
  'config-files',
  'not-installed',
  'unpacked',
  'half-installed',
  'half-configured',
  'triggers-awaited',
  'triggers-pending',
]);
const field = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/u);
const distinct = (items: string[]) => new Set(items).size === items.length;
const sourceArchitecture = z
  .string()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
  .refine((name) => !['all', 'native'].includes(name) && !name.split('-').includes('any'));

function repositoryUrl(text: string) {
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(?:\/[a-zA-Z0-9_./+~-]*)?$/u.test(text)) {
    return false;
  }
  const url = URL.parse(text);
  return (
    url !== null &&
    (url.protocol === 'https:' || url.hostname === '127.0.0.1') &&
    !text.split('/').some((part) => part === '.' || part === '..')
  );
}

// Check the envelope here. Only the selected Node's planner needs GnuPG.
function armored(text: string) {
  const lines = text.replaceAll('\r\n', '\n').replace(/\n$/u, '').split('\n');
  if (
    lines.shift() !== '-----BEGIN PGP PUBLIC KEY BLOCK-----' ||
    lines.pop() !== '-----END PGP PUBLIC KEY BLOCK-----'
  ) {
    return false;
  }
  const start = lines.indexOf('');
  if (start === -1 || !lines.slice(0, start).every((line) => /^[A-Za-z]+: [ -~]*$/u.test(line))) {
    return false;
  }
  if (/^=[A-Za-z0-9+/]{4}$/u.test(lines.at(-1) ?? '')) {
    lines.pop();
  }
  const data = lines.slice(start + 1);
  return data.length > 0 && data.every((line) => /^[A-Za-z0-9+/]+={0,2}$/u.test(line));
}

export const repository = z.strictObject({
  architectures: z.array(sourceArchitecture).min(1).refine(distinct),
  components: z.array(field).min(1).refine(distinct),
  keys: z.string().refine(armored),
  name: z
    .string()
    .max(128)
    .regex(/^[a-z][a-z0-9-]*$/u),
  suite: field,
  uri: z.string().refine(repositoryUrl),
});
export const input = z.strictObject({
  packages: z.array(selector),
  sources: z.array(repository).optional(),
});
export const pkg = z.strictObject({
  architecture: z.string(),
  candidate: z.string().optional(),
  held: z.boolean(),
  installed: z.boolean(),
  key: z.string(),
  name: z.string(),
  offer: z.enum(['available', 'current', 'unknown', 'not-applicable']),
  selected: z.boolean(),
  status: z.union([state, z.literal('missing'), z.literal('reinstreq')]),
  version: z.string().optional(),
});
export type Package = z.infer<typeof pkg>;
export const isAbsent = ({ status }: Package) =>
  status === 'missing' || status === 'not-installed' || status === 'config-files';
/** The public form of a package in the steps of a change. */
export function snapshot({ architecture, held, status, version }: Package) {
  return { architecture, held, status, ...(version ? { version } : {}) };
}
/** Name a few items. A public reason has a limited length, and the steps show the rest. */
export function some(items: string[], separator = ', ', shown = 3) {
  const rest = items.length - shown;
  return items.slice(0, shown).join(separator) + (rest > 0 ? ` and ${rest} more` : '');
}
/** Name as many items in a public reason as it has room for, or else only say what they are. */
export function naming(
  items: string[],
  otherwise: string,
  reason: (named: string) => string,
  separator?: string,
) {
  const texts = [3, 2, 1].map((shown) => reason(some(items, separator, shown)));
  return texts.find((text) => text.length <= 512) ?? reason(otherwise).slice(0, 512);
}
/** The groups that select each `name:architecture`. A bare name means the native architecture. */
export function selectedBy(groups: Record<string, { packages: string[] }>, native: string) {
  const wanted = new Map<string, string[]>();
  for (const [group, { packages }] of Object.entries(groups)) {
    for (const name of packages) {
      const key = name.includes(':') ? name : `${name}:${native}`;
      const sources = wanted.get(key) ?? [];
      if (!sources.includes(group)) {
        sources.push(group);
      }
      wanted.set(key, sources);
    }
  }
  return wanted;
}
export const indexes = z.strictObject({
  checkedAt: z.iso.datetime(),
  expected: z.number().optional(),
  key: z.literal('indexes'),
  name: z.string(),
  newest: z.iso.datetime().optional(),
  oldest: z.iso.datetime().optional(),
  present: z.number().optional(),
  status: z.enum(['unknown', 'missing', 'present']),
});

// A Release can describe a suite with no packages for one of its components.
// Only infer that omission from a usable checksum table and explicit coverage.
function releaseInfo(text: string) {
  const sizes = new Map<string, number>();
  let width = 0;
  for (const line of text.split(/\r?\n/u)) {
    if (!/^[ \t]/u.test(line)) {
      width = /^SHA256:[ \t]*$/iu.test(line) ? 64 : 0;
      if (/^SHA512:[ \t]*$/iu.test(line)) {
        width = 128;
      }
    } else if (width) {
      const [, digest, size, path] = /^\s+([a-f\d]+)\s+(\d+)\s+(\S+)\s*$/iu.exec(line) ?? [];
      if (digest?.length === width && path) {
        sizes.set(path, Number(size));
      }
    }
  }
  const architectures = /^Architectures:[ \t]+(.+)$/imu.exec(text)?.[1]?.trim().split(/\s+/u) ?? [];
  const components = /^Components:[ \t]+(.+)$/imu.exec(text)?.[1]?.trim().split(/\s+/u) ?? [];
  const inline =
    /^No-Support-for-Architecture-all:[ \t]+(.+)$/imu.exec(text)?.[1]?.trim().split(/\s+/u) ?? [];
  return { architectures, components, inline, sizes };
}

// Several targets can share a suite, and a Release can be hundreds of KB.
function releaseReader(reader: Reader) {
  const cache = new Map<string, Promise<ReturnType<typeof releaseInfo> | undefined>>();
  async function load(prefix: string) {
    const text =
      (await reader.release(`${prefix}InRelease`)) ?? (await reader.release(`${prefix}Release`));
    return text ? releaseInfo(text) : undefined;
  }
  return (file: string, meta: string) => {
    const suffix = meta.replaceAll('/', '_');
    if (!file.endsWith(`_${suffix}`)) {
      return undefined;
    }
    const prefix = file.slice(0, -suffix.length);
    const result = cache.get(prefix) ?? load(prefix);
    cache.set(prefix, result);
    return result;
  };
}

function skipped(
  info: ReturnType<typeof releaseInfo> | undefined,
  meta: string,
  arch: string,
  implicit: boolean,
) {
  if (!info) {
    return implicit;
  }
  const { architectures, components, inline, sizes } = info;
  const size = sizes.get(meta);
  // Debian stable lists binary-all but ships those packages in the native index.
  if (implicit) {
    return !architectures.includes('all') || inline.includes('Packages') || !size;
  }
  if (size !== undefined) {
    return size === 0;
  }
  if (architectures.length === 0) {
    return false;
  }
  if (!architectures.includes(arch)) {
    return true;
  }
  const component = /^(.+)\/binary-[^/]+\/Packages$/u.exec(meta)?.[1];
  if (
    !component ||
    !components.some((entry) => entry === component || entry.split('/').at(-1) === component)
  ) {
    return false;
  }
  return sizes.size > 0 && ![...sizes.keys()].some((key) => key.startsWith(`${meta}.`));
}

export async function readIndexes(reader: Reader) {
  return indexEvidence(reader);
}

/**
 * Whether the lists of one source are all present and trusted, or undefined when apt cannot say.
 * Inventory can skip unsupported targets, a refresh cannot.
 */
export async function refreshedIndexes(
  reader: Reader,
  { components, architectures }: Pick<z.infer<typeof repository>, 'components' | 'architectures'>,
) {
  const requested = new Set(
    components.flatMap((component) =>
      architectures.map((arch) => `${component}/binary-${arch}/Packages`),
    ),
  );
  const { status } = await indexEvidence(reader, requested);
  return status === 'unknown' ? undefined : status === 'present';
}

async function indexEvidence(
  reader: Reader,
  requested?: Set<string>,
): Promise<z.infer<typeof indexes>> {
  const base = {
    checkedAt: new Date().toISOString(),
    key: 'indexes' as const,
    name: 'Package indexes',
  };
  // Without --no-release-info apt may silently omit sources it has never fetched.
  const args = ['apt-get', ...memoryOnly, 'indextargets', 'Created-By: Packages'];
  const configured = [
    ...args,
    '--no-release-info',
    '--format',
    '$(FILENAME)\t$(METAKEY)\t$(ARCHITECTURE)',
  ];
  const required = await reader.read([...configured, 'Optional: no']);
  const optional = await reader.read([...configured, 'Optional: yes', 'Architecture: all']);
  const actual = await reader.read([
    ...args,
    '--format',
    '$(FILENAME)',
    ...(requested ? ['Trusted: yes'] : []),
  ]);
  if (required === undefined || optional === undefined || actual === undefined) {
    return { ...base, status: 'unknown' };
  }
  const targets = new Set(required.split('\n').filter(Boolean));
  const implicit = new Set(
    optional.split('\n').filter((target) => target.endsWith('\tall') && !targets.has(target)),
  );
  const release = releaseReader(reader);
  const paths = new Map(
    actual.split('\n').map((path) => [path.replace(/\.(?:lz4|zst|xz|gz|bz2|lzma)$/u, ''), path]),
  );
  const accounted = new Set<string>();
  let presentRequested = false;
  const readings = await Promise.all(
    [...targets, ...implicit].map(async (target) => {
      const [path, meta, arch] = target.split('\t');
      if (!path) {
        return undefined;
      }
      const file = paths.get(path);
      // A leftover file that apt did not list as trusted cannot prove this refresh.
      const time = requested && !file ? undefined : await reader.modified(file ?? path);
      if (requested && meta && arch && requested.has(meta)) {
        accounted.add(meta);
        if (time !== undefined) {
          presentRequested = true;
          return time;
        }
        const info = await release(path, meta);
        const component = meta.split('/')[0]!;
        return info?.architectures.includes(arch) &&
          info.components.includes(component) &&
          info.sizes.get(meta) === 0
          ? 'skipped'
          : undefined;
      }
      if (
        time === undefined &&
        meta &&
        arch &&
        skipped(await release(path, meta), meta, arch, implicit.has(target))
      ) {
        return 'skipped';
      }
      return time;
    }),
  );
  const dates = readings.filter((time) => typeof time === 'number');
  const expected = readings.filter((value) => value !== 'skipped').length;
  const complete = !requested || (presentRequested && accounted.size === requested.size);
  const status = complete && dates.length && dates.length === expected ? 'present' : 'missing';
  return {
    ...base,
    expected,
    present: dates.length,
    status,
    ...(dates.length
      ? {
          newest: new Date(Math.max(...dates)).toISOString(),
          oldest: new Date(Math.min(...dates)).toISOString(),
        }
      : {}),
  };
}

// dpkg-query expands these fields in the guest.
// eslint-disable-next-line no-template-curly-in-string
const format = '${Package}\\t${Architecture}\\t${Status}\\t${Version}\\n';

function enumerate(records: string, native: string, selections: string[]) {
  const wanted = new Set(
    selections.map((name) => (name.includes(':') ? name : `${name}:${native}`)),
  );
  const rows: Package[] = [];
  for (const line of records.split('\n')) {
    const [name, recorded, status, version] = line.split('\t');
    // '*' includes holds on absent packages, but also names known only as dependencies.
    if (status === 'unknown ok not-installed' && !version) {
      continue;
    }
    const architecture = !recorded && status === 'hold ok not-installed' ? native : recorded;
    if (!name || !architecture || !status) {
      return undefined;
    }
    const [want, flag, actual] = status.split(' ');
    const installed = actual === 'installed' && flag === 'ok';
    const key = `${name}:${architecture === 'all' ? native : architecture}`;
    rows.push({
      architecture,
      held: want === 'hold',
      installed,
      key,
      name,
      offer: installed ? 'unknown' : 'not-applicable',
      selected: wanted.delete(key),
      status: flag === 'reinstreq' ? 'reinstreq' : state.parse(actual),
      version: version || undefined,
    });
  }
  for (const key of wanted) {
    const [name, architecture] = key.split(':');
    rows.push({
      architecture: architecture!,
      held: false,
      installed: false,
      key,
      name: name!,
      offer: 'not-applicable',
      selected: true,
      status: 'missing',
    });
  }
  return rows;
}

export type Candidate = {
  /** An index offers this version, not only dpkg's own status file. */
  indexed: boolean;
  /** The publisher releases this version to a share of machines at a time. */
  phased: boolean;
  version: string;
};

// apt-cache can choose the installed version using only dpkg's status file.
// Check the origin lines for that exact version, never the rest of the table.
function candidates(text: string, native: string) {
  const offers = new Map<string, Candidate>();
  for (const block of text.split(/\n(?=\S)/u)) {
    const header = /^([a-z0-9][a-z0-9+.-]+)(?::([a-z0-9-]+))?:\n/u.exec(block);
    const version = /^  Candidate: ([0-9][a-zA-Z0-9.+:~-]*)$/mu.exec(block)?.[1];
    if (!header || !version) {
      continue;
    }
    const key = `${header[1]}:${header[2] ?? native}`;
    let matching = false;
    let indexed = false;
    let phased = false;
    for (const line of block.split('\n')) {
      const entry = /^(?: \*\*\* |     )(\S+)\s+-?\d+/u.exec(line);
      if (entry) {
        matching = entry[1] === version;
        phased ||= matching && / \(phased \d+%\)$/u.test(line);
      }
      if (matching && /^\s+-?\d+ .+ Packages$/u.test(line)) {
        indexed = true;
      }
    }
    offers.set(key, { indexed, phased, version });
  }
  return offers;
}

/** What apt would take of one package from a set of sources. */
export type Policy = {
  /** With the package as it is installed now. Apt can have none. */
  candidate?: string;
  /** What the package lists of the set offer, by version. */
  offers: Map<string, { origins: string[]; priority: number }>;
};

/**
 * Every version in each table of `apt-cache policy`, or undefined when a line is unknown. The
 * priority of a version is the one on its own line: a pin for a package does not show on the lines
 * of the package lists below it. Apt repeats a version that two lists describe differently.
 */
function policies(text: string, native: string) {
  const found = new Map<string, Policy>();
  for (const block of text ? text.split(/\n(?=\S)/u) : []) {
    const [head, table, ...rest] = block.split(/\n {2}Version table:(?:\n|$)/u);
    const [, name, architecture = native] =
      /^([a-z0-9][a-z0-9+.-]+)(?::([a-z0-9-]+))?:\n/u.exec(head!) ?? [];
    const candidate = /^ {2}Candidate: (\(none\)|[0-9][a-zA-Z0-9.+:~-]*)$/mu.exec(head!)?.[1];
    if (!name || !candidate || table === undefined || rest.length) {
      return undefined;
    }
    const offers: Policy['offers'] = new Map();
    let offer: { origins: string[]; priority: number } | undefined;
    for (const line of table.split('\n').filter(Boolean)) {
      const [, version, priority] =
        /^(?: \*\*\*| {4}) ([0-9]\S*) (-?\d+)(?: \(phased \d+%\))?$/u.exec(line) ?? [];
      const origin = /^ {6,}-?\d+ (\S.*)$/u.exec(line)?.[1];
      if (version) {
        const known = offers.get(version);
        offer = {
          origins: known?.origins ?? [],
          priority: Math.max(Number(priority), known?.priority ?? -Infinity),
        };
        offers.set(version, offer);
      } else if (origin && offer) {
        if (origin.endsWith(' Packages')) {
          // Apt leaves out the user and password of a source. They must not get out even if it does not.
          offer.origins.push(origin.replace(/:\/\/[^/\s]*@/u, '://'));
        }
      } else {
        return undefined;
      }
    }
    found.set(`${name}:${architecture}`, {
      offers,
      ...(candidate === '(none)' ? {} : { candidate }),
    });
  }
  return found;
}

/**
 * What apt would take of each package, from its report with the real status of dpkg and one with an
 * empty status. Only the second shows the priorities that the package lists give, because dpkg's own
 * record of an installed version has the priority 100. A package without a report has no policy.
 */
export function readPolicies(
  installed: string,
  listed: string,
  native: string,
): Map<string, Policy> | undefined {
  const now = policies(installed, native);
  const lists = policies(listed, native);
  if (!now || !lists) {
    return undefined;
  }
  return new Map(
    [...now.keys(), ...lists.keys()].map((key) => {
      const candidate = now.get(key)?.candidate;
      const offers: Policy['offers'] = lists.get(key)?.offers ?? new Map();
      return [key, { offers, ...(candidate ? { candidate } : {}) }];
    }),
  );
}

/** How a version compares with another in Debian order, or undefined when dpkg cannot say. */
export async function compare(reader: Reader, version: string, other: string) {
  if (version === other) {
    return 'same';
  }
  // Different spellings can compare equal. A failed comparison proves no relation.
  for (const [operator, relation] of [
    ['gt', 'newer'],
    ['eq', 'same'],
    ['lt', 'older'],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    const holds = await reader.read(['dpkg', '--compare-versions', version, operator, other]);
    if (holds !== undefined) {
      return relation;
    }
  }
  return undefined;
}

/** Apt's candidate for each exact key, and whether every report could be read. */
export async function readCandidates(reader: Reader, keys: string[], native: string) {
  const found = new Map<string, Candidate>();
  let complete = true;
  // Bound argv and the size of each native report on development Nodes.
  for (let offset = 0; offset < keys.length; offset += 256) {
    const batch = keys.slice(offset, offset + 256);
    // Read one batch at a time to keep only one apt cache process resident.
    // eslint-disable-next-line no-await-in-loop
    const output = await reader.read(['apt-cache', ...memoryOnly, 'policy', ...batch]);
    if (output === undefined) {
      complete = false;
      continue;
    }
    for (const [key, candidate] of candidates(output, native)) {
      found.set(key, candidate);
    }
  }
  return { complete, found };
}

// A lower candidate says nothing about whether the installed version is current.
const offers = { newer: 'available', older: 'unknown', same: 'current' } as const;

export async function addOffers(
  reader: Reader,
  packages: Package[],
  native: string,
  complete: boolean,
) {
  const { found } = await readCandidates(
    reader,
    packages.map((row) => row.key),
    native,
  );
  for (const row of packages) {
    const candidate = found.get(row.key);
    if (!candidate) {
      continue;
    }
    row.candidate = candidate.version;
    if (!row.installed || !row.version || !complete || !candidate.indexed) {
      continue;
    }
    // Keep dpkg processes serial on Nodes with many upgrade candidates.
    // eslint-disable-next-line no-await-in-loop
    const relation = await compare(reader, candidate.version, row.version);
    row.offer = offers[relation ?? 'older'];
  }
}

// dpkg-query expands these fields.
// eslint-disable-next-line no-template-curly-in-string
const sourceFormat = '${Package}\\t${Architecture}\\t${source:Package}\\n';

/** The source package that each installed package was built from, by key. */
export async function readSources(reader: Reader, native: string) {
  const report = await reader.read(['dpkg-query', '-W', `-f=${sourceFormat}`]);
  const found = new Map<string, string>();
  for (const line of report?.split('\n') ?? []) {
    const [name, architecture, source] = line.split('\t');
    if (source) {
      found.set(`${name}:${architecture === 'all' ? native : architecture}`, source);
    }
  }
  return found;
}

// dpkg-query expands these fields. A path has a space before it, and no package name starts so.
// eslint-disable-next-line no-template-curly-in-string
const pathFormat = '=${Package}:${Architecture}\\n${db-fsys:Files}\\n';

/** The paths of every package that dpkg knows, by key and without the root, or undefined. */
export async function readPaths(reader: Reader, native: string) {
  const report = await reader.read(['dpkg-query', '-W', `-f=${pathFormat}`]);
  if (!report) {
    return undefined;
  }
  const found = new Map<string, string[]>();
  let paths: string[] = [];
  for (const line of report.split('\n')) {
    if (line.startsWith('=')) {
      paths = [];
      found.set(line.slice(1).replace(/:all$/u, `:${native}`), paths);
    } else if (line.startsWith(' ') && line !== ' /.') {
      paths.push(line.slice(1));
    }
  }
  return found;
}

/** The paths in an archive, written as dpkg lists them and without the root, or undefined. */
export async function readArchive(reader: Reader, file: string) {
  // tar takes an archive that stops between two files for a whole one, so dpkg-deb must succeed too.
  const list = 'set -o pipefail; dpkg-deb --fsys-tarfile "$1" | tar -t --quoting-style=literal';
  const report = await reader.read(['/bin/bash', '-c', list, 'bash', file]);
  return report
    ?.split('\n')
    .map((path) => `/${path.replace(/^\.?\//u, '').replace(/\/$/u, '')}`)
    .filter((path) => path !== '/');
}

/** The dpkg listing with a row for each selection, or undefined when it cannot be read in full. */
export async function readPackages(reader: Reader, selections: string[]) {
  // dpkg-query can succeed with no records when the status database is missing.
  const database = await reader.modified('/var/lib/dpkg/status');
  const native = await reader.read(['dpkg', '--print-architecture']);
  const records = await reader.read(['dpkg-query', '-W', `-f=${format}`, '*']);
  if (database === undefined || !native || !records) {
    return undefined;
  }
  const packages = enumerate(records, native, selections);
  return packages && { native, packages };
}
