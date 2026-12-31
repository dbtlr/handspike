import { createHash } from 'node:crypto';
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Step, TransactionResult } from '@handspike/api/recipe.js';
import { z } from 'zod';

import type { Reader, input, repository } from './apt-native.js';

export type Source = z.infer<typeof repository>;
export type SourceHost = {
  parts: string;
  records: string;
  owner: number;
  fingerprints: (keys: string) => Promise<string[] | undefined>;
  architectures: () => Promise<string[] | undefined>;
  configured: (selectedFiles: string[]) => Promise<string | undefined>;
  refresh: (path: string, source: Source) => Promise<boolean>;
};

const digest = (file: string) => createHash('sha256').update(file).digest('hex');
function render({ uri, suite, components, architectures, keys }: Source) {
  const block = keys
    .replaceAll('\r\n', '\n')
    .trimEnd()
    .split('\n')
    .map((line) => ` ${line || '.'}`);
  return [
    'Types: deb',
    `URIs: ${uri}`,
    `Suites: ${suite}`,
    `Components: ${components.join(' ')}`,
    `Architectures: ${architectures.join(' ')}`,
    'Signed-By:',
    ...block,
    '',
  ].join('\n');
}

type Groups = Record<string, z.infer<typeof input>>;

const summary = z.strictObject({
  architectures: z.array(z.string()),
  components: z.array(z.string()),
  digest: z.string(),
  fingerprints: z.array(z.string()),
  suite: z.string(),
  uri: z.string(),
});
type Summary = z.infer<typeof summary>;
export const sourceState = z.strictObject({ repository: z.string() });
type SourceState = z.infer<typeof sourceState>;
// A pending record precedes the source rename. Either side of that rename can survive a stop.
const journal = z.strictObject({
  file: z.string(),
  pending: z.string().nullable(),
  previous: summary.nullable(),
  proposed: summary,
  verified: summary.nullable(),
});
type Journal = z.infer<typeof journal>;
type Review = {
  pending: string | null;
  step: Step;
  source: Source;
  file: string;
  active: Summary | null;
  verified: Summary | null;
  proposed: Summary;
};
const destination = (host: SourceHost, name: string) =>
  join(host.parts, `handspike-${name}.sources`);
const record = (host: SourceHost, name: string) => join(host.records, `${name}.json`);

function trusted(host: SourceHost, path: string, directory = false) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) {
    return false;
  }
  if (
    info.uid !== host.owner ||
    (info.mode & 0o022) !== 0 ||
    !(directory ? info.isDirectory() : info.isFile())
  ) {
    throw new Error('Unexpected owner, permissions or file type');
  }
  return true;
}

function observe(host: SourceHost, name: string) {
  const path = destination(host, name);
  const exists = trusted(host, path);
  const saved = record(host, name);
  if (!trusted(host, saved)) {
    if (exists) {
      throw new Error('Unrecognized destination');
    }
    return { active: null, pending: null, verified: null };
  }
  const data = journal.parse(JSON.parse(readFileSync(saved, 'utf8')));
  if (
    digest(data.file) !== data.proposed.digest ||
    (!data.pending && !isDeepStrictEqual(data.proposed, data.verified))
  ) {
    throw new Error('Inconsistent record');
  }
  const actual = exists ? digest(readFileSync(path, 'utf8')) : null;
  const active = actual === data.proposed.digest ? data.proposed : data.previous;
  if (
    actual !== data.proposed.digest &&
    (!data.pending || actual !== (data.previous?.digest ?? null))
  ) {
    throw new Error('Unexpected source material');
  }
  return { active, pending: data.pending, verified: data.verified };
}

async function review(host: SourceHost, source: Source): Promise<Review | { blocked: string }> {
  const { name, uri, suite, architectures, components } = source;
  const before = observe(host, name);
  if (before.verified && !isDeepStrictEqual(location(before.verified), location(source))) {
    return { blocked: 'Cannot replace a verified source. Restore its previous declaration.' };
  }
  const fingerprints = await host.fingerprints(source.keys);
  if (!fingerprints?.length) {
    return { blocked: 'Cannot read public keys. Check gpg and the supplied certificates.' };
  }
  const file = render(source);
  const proposed = { architectures, components, digest: digest(file), fingerprints, suite, uri };
  const current = before.active?.fingerprints ?? [];
  const added = fingerprints.filter((key) => !current.includes(key));
  const removed = current.filter((key) => !fingerprints.includes(key));
  return {
    active: before.active,
    file,
    pending: before.pending,
    proposed,
    source,
    step: {
      action: 'source',
      before,
      key: `source/${name}`,
      privileged: true,
      proposed: { ...proposed, added, removed },
      reason: before.pending
        ? 'Review the active source and retry its pending refresh before changing packages.'
        : 'Review the repository and signing keys before refreshing its indexes.',
    },
    verified: before.verified,
  };
}

type Prior = Record<string, SourceState | { adopted: boolean }>;
function location({ uri, suite, components, architectures }: Source | Summary) {
  return { architectures, components, suite, uri };
}

// Apt groups entries by the directory of the Release file, even across transports.
// For existing entries apt computes BASE_URI itself, including exact-path suites.
function releaseDirectory(base: string) {
  const address = new URL(base.replace(/^[a-z][a-z0-9+.-]*:\/\/(?=[^/])/iu, 'https://'));
  return address.href.replace(/\/+$/u, '');
}

function identity({ uri, suite }: Source) {
  return releaseDirectory(`${uri.replace(/\/+$/u, '')}/dists/${suite}/`);
}

function selections(groups: Groups) {
  const byName = new Map<string, Source>();
  const locations = new Map<string, string>();
  for (const source of Object.values(groups).flatMap((group) => group.sources ?? [])) {
    const key = identity(source);
    const prior = byName.get(source.name);
    if (
      (prior && !isDeepStrictEqual(prior, source)) ||
      (locations.has(key) && locations.get(key) !== source.name)
    ) {
      throw new Error('Conflicting declarations');
    }
    byName.set(source.name, source);
    locations.set(key, source.name);
  }
  return byName;
}

/** Include failed first writes, which have no verified record on the Hub yet. */
function recorded(host: SourceHost) {
  if (!trusted(host, host.records, true)) {
    return [];
  }
  return readdirSync(host.records)
    .filter((name) => !name.startsWith('.'))
    .map((name) => {
      if (!/^[a-z][a-z0-9-]*\.json$/u.test(name)) {
        throw new Error('Invalid source record');
      }
      return name.slice(0, -5);
    });
}

export async function sources(
  reader: Reader,
  groups: Groups,
  managed: Prior,
): Promise<Review | { blocked: string } | undefined> {
  const host = reader.repositories;
  try {
    const selected = selections(groups);
    const saved = host ? recorded(host) : [];
    const prior = Object.keys(managed).filter((key) => key.startsWith('source/'));
    if (
      saved.some((name) => !selected.has(name)) ||
      prior.some((key) => !saved.includes(key.slice(7)))
    ) {
      return {
        blocked: 'A managed or pending source is missing. Restore its declaration and record.',
      };
    }
    if (!selected.size) {
      return undefined;
    }
    if (!host || !trusted(host, host.parts, true)) {
      return { blocked: 'Cannot inspect apt source files.' };
    }
    const enabled = await host.architectures();
    const entries = await host.configured(
      [...selected.keys()].map((name) => destination(host, name)),
    );
    if (!enabled || entries === undefined) {
      return {
        blocked: 'Cannot read active apt sources and architectures. Check for conflicting entries.',
      };
    }
    let first: Review | undefined;
    for (const [name, source] of selected) {
      if (source.architectures.some((arch) => !enabled.includes(arch))) {
        return { blocked: 'The source requests an architecture not enabled on this Node.' };
      }
      for (const line of entries.split('\n').filter(Boolean)) {
        const [base, entry] = line.split('\t');
        if (!base || !entry) {
          throw new Error('Unknown source');
        }
        if (
          releaseDirectory(base) === identity(source) &&
          entry !== `${destination(host, name)}:1`
        ) {
          return { blocked: 'Another apt entry already uses this Release file.' };
        }
      }
      // Keep native key readers serial on small Nodes.
      // eslint-disable-next-line no-await-in-loop
      const next = await review(host, source);
      if ('blocked' in next) {
        return next;
      }
      const known = managed[next.step.key];
      if (
        !next.verified ||
        next.verified.digest !== next.proposed.digest ||
        !known ||
        !('repository' in known) ||
        known.repository !== next.proposed.digest ||
        next.pending
      ) {
        first ??= next;
      }
    }
    return first;
  } catch {
    return {
      blocked:
        'Conflicting apt sources or unexpected file or record. Check ownership and restore the reviewed file before retrying.',
    };
  }
}

function sync(path: string) {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function replace(path: string, contents: string) {
  const temp = join(dirname(path), `.handspike-${crypto.randomUUID()}`);
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeFileSync(fd, contents);
    fchmodSync(fd, 0o644);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  sync(dirname(path));
}

export async function applySource(
  reader: Reader,
  groups: Groups,
  managed: Prior,
  step: Step,
  startBefore: number,
): Promise<TransactionResult<SourceState>> {
  const host = reader.repositories;
  const next = await sources(reader, groups, managed);
  if (!host || !next || 'blocked' in next || !isDeepStrictEqual(next.step, step)) {
    return { kind: 'stale', reason: 'The reviewed source changed.' };
  }
  const { file, source, active, verified, proposed } = next;
  const path = destination(host, source.name);
  const saved = record(host, source.name);
  const pending: Journal = {
    file,
    pending: crypto.randomUUID(),
    previous: active,
    proposed,
    verified,
  };
  const { key } = step;
  if (performance.now() >= startBefore) {
    return { kind: 'blocked', reason: 'The time to start the source change was over.' };
  }
  try {
    if (!trusted(host, host.records, true)) {
      mkdirSync(host.records, { mode: 0o755 });
      sync(dirname(host.records));
    }
    replace(saved, JSON.stringify(pending));
    replace(path, file);
    const refreshed = await host.refresh(path, source);
    const observed = observe(host, source.name);
    if (observed.active?.digest !== proposed.digest || observed.pending !== pending.pending) {
      throw new Error('Source changed');
    }
    if (!refreshed) {
      return {
        kind: 'applied',
        results: [
          {
            key,
            outcome: 'failed',
            reason:
              'Source active but refresh failed. Package changes blocked. Check the source, keys and connectivity, then review a new plan.',
          },
        ],
      };
    }
    replace(
      saved,
      JSON.stringify({ ...pending, pending: null, previous: null, verified: proposed }),
    );
    return {
      kind: 'applied',
      results: [
        { after: proposed, key, outcome: 'verified', state: { repository: proposed.digest } },
      ],
    };
  } catch {
    return {
      kind: 'applied',
      results: [
        {
          key,
          outcome: 'uncertain',
          reason:
            'Cannot verify the source or refresh. Check the active file and review a new plan before changing packages.',
        },
      ],
    };
  }
}

/** A receipt is evidence for the exact reviewed file, even if the Hub now wants different keys. */
export function confirmSource(reader: Reader, step: Step) {
  const host = reader.repositories;
  const match = /^source\/([a-z][a-z0-9-]*)$/u.exec(step.key);
  const { data } = summary.loose().safeParse(step.proposed);
  if (!host || !match || !data) {
    return [];
  }
  try {
    if (!trusted(host, host.records, true) || !trusted(host, host.parts, true)) {
      return [];
    }
    const { active, verified, pending } = observe(host, match[1]!);
    if (!pending && verified && active?.digest === data.digest && verified.digest === data.digest) {
      return [{ after: verified, key: step.key, state: { repository: verified.digest } }];
    }
  } catch {
    // A missing or inconsistent receipt cannot confirm a lost step.
  }
  return [];
}
