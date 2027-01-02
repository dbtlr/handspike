import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import type { Step, TransactionResult } from '@handspike/api/recipe.js';
import { z } from 'zod';

import type { Policy, Reader, input, repository } from './apt-native.js';
import { judge } from './apt-retire.js';

export type Source = z.infer<typeof repository>;
export type SourceHost = {
  parts: string;
  paths: () => Promise<{ main: string; parts: string } | undefined>;
  records: string;
  owner: number;
  fingerprints: (keys: string) => Promise<string[] | undefined>;
  architectures: () => Promise<string[] | undefined>;
  configured: (selectedFiles: string[]) => Promise<string | undefined>;
  refresh: (path: string, source: Source) => Promise<boolean>;
  /** Whether apt has and trusts every list of the one source in this file. */
  lists: (path: string, source: Scope) => Promise<'complete' | 'incomplete' | undefined>;
  /** The source files with a package list that apt does not trust. */
  untrusted: () => Promise<string[] | undefined>;
  /**
   * Read the given fragments with no main list unless `main` supplies one.
   * `clearDefaultRelease` clears the Node's default release for this view.
   */
  view: (
    files: string[],
    keys: string[],
    native: string,
    options?: { main?: string; clearDefaultRelease?: boolean },
  ) => Promise<Map<string, Policy> | undefined>;
};
type Scope = Pick<Source, 'architectures' | 'components'>;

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

export type Groups = Record<string, z.infer<typeof input>>;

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
  /** A retirement began. The source file can be gone. */
  retiring: z.string().optional(),
  verified: summary.nullable(),
});
type Journal = z.infer<typeof journal>;
/** The public state of a source. Without an active file apt does not read it. */
export type Observed = {
  active: Summary | null;
  pending: string | null;
  verified: Summary | null;
};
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

function observe(host: SourceHost, name: string): Observed {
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
  const pending = data.retiring ?? data.pending;
  if (data.retiring && !exists) {
    return { active: null, pending, verified: data.verified };
  }
  const actual = exists ? digest(readFileSync(path, 'utf8')) : null;
  const active = actual === data.proposed.digest ? data.proposed : data.previous;
  if (
    actual !== data.proposed.digest &&
    (!data.pending || actual !== (data.previous?.digest ?? null))
  ) {
    throw new Error('Unexpected source material');
  }
  return { active, pending, verified: data.verified };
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
      // Apt reads no source whose file an interrupted retirement already deleted.
      reason:
        before.pending && before.active
          ? 'Review the active source and retry its pending refresh before changing packages.'
          : 'Review the repository and signing keys before refreshing its indexes.',
    },
    verified: before.verified,
  };
}

export type Prior = Record<string, SourceState | { adopted: boolean }>;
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

function declarations(groups: Groups) {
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

/** The name in `source/<name>`, which becomes part of a path. */
function nameOf(key: string) {
  const name = /^source\/([a-z][a-z0-9-]*)$/u.exec(key)?.[1];
  if (!name) {
    throw new Error('Invalid source name');
  }
  return name;
}

/**
 * The sources that the Node or the Hub has a record of and that no group declares, in the order of
 * their retirements. Those without a record on the Hub come first: once their Node has nothing else
 * that is managed, no later plan may reach it. Any `release` still comes before them.
 */
function findDropped(selected: Map<string, Source>, saved: string[], known: string[]) {
  return [...new Set([...saved, ...known])]
    .filter((name) => !selected.has(name))
    .toSorted(
      (one, other) =>
        Number(known.includes(one)) - Number(known.includes(other)) || (one < other ? -1 : 1),
    );
}

/** The first declared source that needs a review, or undefined when all of them are in order. */
async function reviewDeclared(
  host: SourceHost,
  selected: Map<string, Source>,
  managed: Prior,
): Promise<Review | { blocked: string } | undefined> {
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
      if (releaseDirectory(base) === identity(source) && entry !== `${destination(host, name)}:1`) {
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
}

/** Why the plan stops, with the packages that stop it. */
type Blocked = { blocked: string; steps?: Step[] };
/**
 * The one step that is due for a source. A null step means that the dropped sources wait for
 * packages, so a plan may only uninstall. `dropped` names them in the order of their retirements:
 * those without a record on the Hub first. Any `release` comes before every retirement.
 */
type Due = {
  dropped: string[];
  files?: string[];
  main: string;
  review?: Review;
  step: Step | null;
};

const unexpected =
  'Conflicting apt sources or unexpected file or record. Check ownership and restore the reviewed file before retrying.';

const unknownPaths =
  'Cannot verify apt source paths. Check that the recipe account can read apt configuration. Check Dir::Etc::sourcelist, Dir::Etc::sourceparts and their parent settings for apt-get and apt-cache.';

function sameFile(info: BigIntStats, path: string | Buffer) {
  const other = statSync(path, { bigint: true, throwIfNoEntry: false });
  return other && info.dev === other.dev && info.ino === other.ino;
}

/** A dangling main list can still name a dropped file after an interrupted retirement. */
function droppedMain(host: SourceHost, main: string, dropped: string[]) {
  if (!main || !dropped.length) {
    return undefined;
  }
  const info = statSync(main, { bigint: true, throwIfNoEntry: false });
  if (info) {
    return dropped.find((name) => sameFile(info, destination(host, name)));
  }
  return droppedEntry(host, main, droppedNames(host, dropped));
}

function droppedNames(host: SourceHost, dropped: string[]) {
  return new Map(dropped.map((name) => [basename(destination(host, name)), name]));
}

/** Retirement removes a directory entry. A hard link under another name survives it. */
function droppedEntry(host: SourceHost, file: string, names: ReadonlyMap<string, string>) {
  // Linux paths are bytes. Only the managed filename, which must be ASCII, needs decoding.
  const slash = Buffer.from('/');
  let path: Buffer = Buffer.from(file);
  for (let hops = 0; hops <= 40; hops += 1) {
    // A dangling main list can name a missing file with trailing slashes. Ignore them
    // for the comparison only, leaving the path for the filesystem unchanged.
    let end = path.length;
    while (end > 1 && path[end - 1] === slash[0]) {
      end -= 1;
    }
    const start = path.lastIndexOf(slash, end - 1) + 1;
    const parent = path.subarray(0, start);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const match = names.get(path.toString('utf8', start, end));
      return match && sameFile(statSync(host.parts, { bigint: true }), parent) ? match : undefined;
    }
    const target = readlinkSync(path, { encoding: 'buffer' });
    // Resolve each parent so directory aliases and '..' work without growing the path.
    path =
      target[0] === slash[0]
        ? target
        : Buffer.concat([realpathSync.native(parent, { encoding: 'buffer' }), slash, target]);
  }
  throw new Error('Cannot resolve the source file');
}

/** The main list stays in the remaining view. It must not lead back to a file being retired. */
async function checkPaths(host: SourceHost, dropped: string[]) {
  try {
    const paths = await host.paths();
    if (!paths) {
      return { blocked: unknownPaths };
    }
    if (
      paths.parts !== host.parts ||
      lstatSync(host.parts, { throwIfNoEntry: false })?.isSymbolicLink()
    ) {
      return {
        blocked:
          'Set Dir::Etc::sourceparts to /etc/apt/sources.list.d on the Node without a directory alias.',
      };
    }
    try {
      if (!trusted(host, host.parts, true)) {
        return { blocked: 'Cannot inspect apt source files.' };
      }
    } catch {
      return { blocked: unexpected };
    }
    const name = droppedMain(host, paths.main, dropped);
    if (name) {
      return {
        blocked: `Dir::Etc::sourcelist points to the dropped source ${name}. Use a separate main list on the Node.`,
      };
    }
    return paths;
  } catch {
    return { blocked: unknownPaths };
  }
}

/** Read the paths only if the Node, Hub or workspace knows a source. */
async function sourceSet(reader: Reader, groups: Groups, managed: Prior) {
  const host = reader.repositories;
  try {
    const selected = declarations(groups);
    const saved = host ? recorded(host) : [];
    const known = Object.keys(managed)
      .filter((key) => key.startsWith('source/'))
      .map((key) => nameOf(key));
    const dropped = findDropped(selected, saved, known);
    if (!selected.size && !dropped.length) {
      return undefined;
    }
    if (!host) {
      return { blocked: 'Cannot inspect apt source files.' };
    }
    const paths = await checkPaths(host, dropped);
    if ('blocked' in paths) {
      return paths;
    }
    return { dropped, host, main: paths.main, saved, selected };
  } catch {
    return { blocked: unexpected };
  }
}

/** A reviewed package transaction can wait for apt's lock after the last plan. */
export async function sourcePathProblem(reader: Reader, groups: Groups, managed: Prior) {
  const set = await sourceSet(reader, groups, managed);
  return set && 'blocked' in set ? set.blocked : undefined;
}

/** What to do about the sources before any package may change, or undefined when nothing is due. */
export async function sources(
  reader: Reader,
  groups: Groups,
  managed: Prior,
): Promise<Blocked | Due | undefined> {
  const set = await sourceSet(reader, groups, managed);
  if (!set || 'blocked' in set) {
    return set;
  }
  const { host, selected, saved, dropped, main } = set;
  try {
    const due = selected.size ? await reviewDeclared(host, selected, managed) : undefined;
    if (due) {
      return 'blocked' in due ? due : { dropped, main, review: due, step: due.step };
    }
    if (!dropped.length) {
      return undefined;
    }
    const names = droppedNames(host, dropped);
    const files = readdirSync(host.parts)
      .filter((name) => /\.(?:list|sources)$/u.test(name))
      .toSorted()
      .map((name) => join(host.parts, name))
      // Apt skips fragments it cannot stat, including links into a private directory.
      .filter((file) => existsSync(file) && !droppedEntry(host, file, names));
    // Every refresh of a declared source is finished here, so all of their files can count.
    const result = await judge(reader, host, {
      dropped: dropped.map((name) => ({
        before: observe(host, name),
        file: destination(host, name),
        name,
        recorded: saved.includes(name),
      })),
      files,
      groups,
      main,
      managed,
    });
    return 'blocked' in result ? result : { ...result, files, main };
  } catch {
    return { blocked: unexpected };
  }
}

/** Show apt these source files alone, through a private folder of links that is removed again. */
export async function linked<T>(files: string[], use: (folder: string) => Promise<T>) {
  const temporary = resolve(tmpdir());
  const folder = mkdtempSync(join(temporary, 'handspike-sources-'));
  try {
    const { mode, uid } = lstatSync(folder);
    if (uid !== process.geteuid?.() || (mode & 0o777) !== 0o700) {
      throw new Error('Unexpected owner or permissions');
    }
    for (const file of files) {
      symlinkSync(file, join(folder, basename(file)));
    }
    return await use(folder);
  } finally {
    rmSync(folder, { force: true, recursive: true });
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

/** Gathering package evidence can take seconds. Check the locations again before the first write. */
async function beforeWrite(reader: Reader, groups: Groups, managed: Prior) {
  const next = await sources(reader, groups, managed);
  if (!next || 'blocked' in next) {
    return next;
  }
  const host = reader.repositories!;
  const paths = await checkPaths(host, next.dropped);
  if ('blocked' in paths) {
    return paths;
  }
  try {
    if (next.step?.action === 'retire') {
      const names = droppedNames(host, next.dropped);
      if (next.files?.some((file) => droppedEntry(host, file, names))) {
        return undefined;
      }
    }
  } catch {
    return { blocked: unexpected };
  }
  return paths.main === next.main ? next : undefined;
}

export async function applySource(
  reader: Reader,
  groups: Groups,
  managed: Prior,
  step: Step,
  startBefore: number,
): Promise<TransactionResult<SourceState>> {
  const host = reader.repositories;
  const next = await beforeWrite(reader, groups, managed);
  if (next && 'blocked' in next) {
    return { kind: 'blocked', reason: next.blocked };
  }
  const due = next?.review;
  if (!host || !due || !isDeepStrictEqual(due.step, step)) {
    return { kind: 'stale', reason: 'The reviewed source changed.' };
  }
  const { file, source, active, verified, proposed } = due;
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

/** Whether a source has left the Node. A place that cannot be inspected throws. */
function isGone(host: SourceHost, name: string) {
  if (!trusted(host, host.parts, true)) {
    throw new Error('Cannot inspect the source files');
  }
  trusted(host, host.records, true);
  return !trusted(host, destination(host, name)) && !trusted(host, record(host, name));
}

const nowhere: Observed = { active: null, pending: null, verified: null };

/** Delete a file, also when an earlier retirement already did, and keep that through a stop. */
function remove(path: string) {
  rmSync(path, { force: true });
  sync(dirname(path));
}

const moved = {
  kind: 'stale',
  reason: 'The dropped source or what needs it changed.',
} as const;

/** Plan again, and say why the reviewed step no longer holds, or undefined when it does. */
async function differs(
  reader: Reader,
  groups: Groups,
  managed: Prior,
  step: Step,
): Promise<{ kind: 'stale' | 'blocked'; reason: string } | undefined> {
  const next = await beforeWrite(reader, groups, managed);
  if (next && 'blocked' in next) {
    return { kind: 'blocked', reason: next.blocked };
  }
  return isDeepStrictEqual(next?.step, step) ? undefined : moved;
}

/** Remove a source that no package needs, as root. Its mark lets a later plan finish the work. */
export async function retireSource(
  reader: Reader,
  groups: Groups,
  managed: Prior,
  step: Step,
  startBefore: number,
): Promise<TransactionResult<SourceState>> {
  const difference = await differs(reader, groups, managed, step);
  if (difference) {
    return difference;
  }
  const host = reader.repositories!;
  const { key } = step;
  const name = nameOf(key);
  const saved = record(host, name);
  if (performance.now() >= startBefore) {
    return { kind: 'blocked', reason: 'The time to start the source change was over.' };
  }
  // The plan above looked at the file before it read the packages, which takes seconds. Nothing may
  // wait between this look and the mark.
  try {
    const before = z.record(z.string(), z.json()).parse(step.before);
    if (!isDeepStrictEqual({ ...before, ...observe(host, name) }, before)) {
      return moved;
    }
  } catch {
    return { kind: 'blocked', reason: unexpected };
  }
  try {
    const data = journal.parse(JSON.parse(readFileSync(saved, 'utf8')));
    replace(saved, JSON.stringify({ ...data, retiring: crypto.randomUUID() }));
  } catch {
    const reason = 'Cannot mark the retirement in the record of the source. Nothing was deleted.';
    return { kind: 'applied', results: [{ key, outcome: 'failed', reason }] };
  }
  try {
    remove(destination(host, name));
    remove(saved);
    if (!isGone(host, name)) {
      throw new Error('Source still present');
    }
    return {
      kind: 'applied',
      results: [{ after: nowhere, key, outcome: 'verified', state: null }],
    };
  } catch {
    const reason =
      'Cannot verify that the source is gone. Its file or its record can remain. Review a new plan to finish.';
    return { kind: 'applied', results: [{ key, outcome: 'uncertain', reason }] };
  }
}

/** Retire the record on the Hub of a source that is already gone from the Node. */
export async function releaseSource(
  reader: Reader,
  groups: Groups,
  managed: Prior,
  step: Step,
): Promise<TransactionResult<SourceState>> {
  return (
    (await differs(reader, groups, managed, step)) ?? {
      kind: 'applied',
      results: [{ after: step.before, key: step.key, outcome: 'verified', state: null }],
    }
  );
}

/** A lost retirement is done only when the Node shows neither the file nor the record. */
export function confirmRetirement(reader: Reader, { key }: Step) {
  const host = reader.repositories;
  try {
    return host && isGone(host, nameOf(key)) ? [{ after: nowhere, key, state: null }] : [];
  } catch {
    return [];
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
