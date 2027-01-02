import type { Step, TransactionResult } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { isAbsent, readArchive, readPackages, readPaths, snapshot, some } from './apt-native.js';
import type { Package, Reader } from './apt-native.js';

export const target = z.strictObject({ architecture: z.string(), version: z.string() });
/**
 * An uninstall leaves configuration, also on a Node that purges by default. The list that apt gives
 * to the check does not tell a purge from a removal, so nothing later could notice.
 */
export const keepConfiguration = ['-o', 'APT::Get::Purge=false'];
/**
 * A Node can make apt refresh the package lists before it installs. A simulation then does so too,
 * which fails for the recipe account and changes the lists as root.
 */
export const keepLists = ['-o', 'APT::Update=false'];
/** From 30 on, apt words its reports, its totals and its errors in another way. */
export const plainOutput = ['-o', 'APT::Output-Version=0'];

export type AptRun = {
  /** Apt asked for the check, so it had its lock and knew what to do. */
  asked: boolean;
  /** Apt was stopped before it asked, because the time to start was over. */
  late: boolean;
  /** The errors of apt. They can name private sources. */
  messages: string;
};
/**
 * Run one apt transaction. `check` gets the final list of apt while apt holds the lock of dpkg, and
 * apt goes on only if it answers true. It answers when apt and every dpkg of it have ended.
 */
export type RunApt = (
  operands: string[],
  how: { check: (list: string) => Promise<boolean>; startWithin: number },
) => Promise<AptRun>;

/** Fit a public reason, because one that is too long would discard the whole answer. */
const brief = (reason: string) => reason.slice(0, 512);
const stale = (reason: string) => ({ kind: 'stale' as const, reason: brief(reason) });

/** One entry of the list: what is installed now, what apt would leave, and its archive. */
type Entry = { file: string; from: string | null; key: string; to: z.infer<typeof target> | null };

/** Read the list that apt passes to a hook with `Version "3"`, or undefined when a line is unknown. */
function readList(text: string, native: string) {
  const [header, ...rest] = text.split('\n');
  const start = rest.indexOf('');
  if (header !== 'VERSION 3' || start === -1) {
    return undefined;
  }
  const changes = new Map<string, Entry>();
  const configured = new Set<string>();
  for (const line of rest.slice(start + 1).filter(Boolean)) {
    // name, version, architecture and multi-arch now, a direction, the same three then, what to do.
    const fields = /^(\S+) (\S+) (\S+) \S+ [<=>] (\S+) (\S+) \S+ (\S.*)$/u.exec(line);
    if (!fields) {
      return undefined;
    }
    const [, name, from, architectureNow, version, architectureThen, work] = fields;
    const removes = work === '**REMOVE**';
    const architecture = removes ? architectureNow! : architectureThen!;
    const key = `${name}:${architecture === 'all' ? native : architecture}`;
    if (work === '**CONFIGURE**') {
      configured.add(key);
      continue;
    }
    if (changes.has(key)) {
      return undefined;
    }
    changes.set(key, {
      file: work!,
      from: from === '-' ? null : from!,
      key,
      to: removes ? null : { architecture, version: version! },
    });
  }
  return { changes, configured };
}

/** Whether apt carries this step out. The others change only what Handspike manages. */
const changesPackage = (step: Step) => step.proposed !== undefined;

const versionBefore = z.object({ status: z.string(), version: z.string().optional() });
const isAs = (step: Step, { from, to }: Entry) => {
  const { data: before } = versionBefore.safeParse(step.before);
  const installed = before?.status === 'installed' ? before.version : null;
  return before !== undefined && from === installed && Bun.deepEquals(to, step.proposed);
};
const wording = ({ from, key, to }: Entry) => {
  if (!to) {
    return `remove ${key}`;
  }
  return from === null
    ? `install ${key} ${to.version}`
    : `change ${key} from ${from} to ${to.version}`;
};

/** Whether dpkg still shows this package as it was planned. A missing one has no architecture. */
function isUnchanged(step: Step, row: Package) {
  const { data } = z.looseObject({ architecture: z.string() }).safeParse(step.before);
  const now = snapshot(row);
  return (
    data !== undefined &&
    Bun.deepEquals(row.version ? now : { ...now, architecture: data.architecture }, data)
  );
}

/** Name the steps whose package is not as it was planned. */
function movedSince(steps: Step[], packages: Package[]) {
  const rows = new Map(packages.map((row) => [row.key, row]));
  const moved = steps.filter((step) => !isUnchanged(step, rows.get(step.key)!));
  return moved.length
    ? `Changed on the Node since the plan: ${some(moved.map((step) => step.key))}.`
    : undefined;
}

/** Say how the packages on the Node differ from the ones that were planned, or list them. */
async function drift(reader: Reader, steps: Step[]): Promise<string | Package[]> {
  const listing = await readPackages(
    reader,
    steps.map((step) => step.key),
  );
  if (!listing) {
    return 'Cannot read the dpkg package database.';
  }
  const { packages } = listing;
  const unfinished = packages.filter((row) => !row.installed && !isAbsent(row));
  if (unfinished.length) {
    return `dpkg has unfinished work since the plan: ${some(unfinished.map((row) => `${row.key} (${row.status})`))}.`;
  }
  return movedSince(steps, packages) ?? packages;
}

/**
 * The installed packages that dpkg could remove by itself during this transaction, which it does not
 * tell apt. It can do that once every path of a package also belongs to another one. The packages of
 * the transaction count with the paths of their archives, and those that it uninstalls only as other
 * owners. Undefined when a path cannot be read.
 */
async function removable(
  reader: Reader,
  changes: Map<string, Entry>,
  { native, packages }: { native: string; packages: Package[] },
) {
  const archives = [...changes.values()].filter(({ to }) => to);
  if (!archives.length) {
    // dpkg does this only when it unpacks an archive.
    return [];
  }
  const known = await readPaths(reader, native);
  if (!known) {
    return undefined;
  }
  const after = new Map<string, string[] | undefined>();
  for (const { installed, key } of packages) {
    if (installed) {
      after.set(key, known.get(key));
    }
  }
  for (const { key } of changes.values()) {
    after.delete(key);
  }
  for (const { file, key } of archives) {
    // One at a time, because a large archive takes a processor to unpack.
    // eslint-disable-next-line no-await-in-loop
    const paths = await readArchive(reader, file);
    if (!paths) {
      return undefined;
    }
    after.set(key, paths);
  }
  // The name of the only owner of a path, or null when packages with different names have it. The
  // same package of another architecture is no other owner.
  const owners = new Map<string, string | null>();
  for (const [key, paths] of [...known, ...after]) {
    const [name] = key.split(':');
    for (const path of paths ?? []) {
      const owner = owners.get(path);
      owners.set(path, owner === undefined || owner === name ? name! : null);
    }
  }
  const lost: string[] = [];
  for (const [key, paths] of after) {
    if (!paths) {
      return undefined;
    }
    if (paths.length && paths.every((path) => owners.get(path) === null)) {
      lost.push(key);
    }
  }
  return lost;
}

type Refusal = { kind: 'stale' | 'blocked'; reason: string };

/**
 * Refuse the transaction that apt is about to start, or answer with the packages before it. The list
 * of apt shows neither holds nor packages that only wait for a trigger, so dpkg is read again.
 */
async function judge(
  reader: Reader,
  list: string,
  { native, steps }: { native: string; steps: Step[] },
): Promise<Refusal | Package[]> {
  const packages = await drift(reader, steps);
  if (typeof packages === 'string') {
    return stale(packages);
  }
  const read = readList(list, native);
  if (!read) {
    return stale('The list of apt cannot be read in full.');
  }
  const due = steps.filter(changesPackage);
  const reviewed = new Map(due.map((step) => [step.key, step]));
  const { changes, configured } = read;
  const other = [
    ...[...changes.values()]
      .filter((entry) => !reviewed.has(entry.key) || !isAs(reviewed.get(entry.key)!, entry))
      .map(wording),
    ...due.filter(({ key }) => !changes.has(key)).map(({ key }) => `leave ${key} as it is`),
    ...[...configured].filter((key) => !changes.has(key)).map((key) => `finish ${key}`),
  ];
  if (other.length) {
    return stale(`Apt would now ${some(other, '; ')}, unlike the plan.`);
  }
  const lost = await removable(reader, changes, { native, packages });
  if (!lost?.length) {
    const reason = 'Cannot read the paths of the packages and their archives. No package changed.';
    return lost ? packages : { kind: 'blocked', reason };
  }
  return {
    kind: 'blocked',
    reason: brief(
      `dpkg could remove ${some(lost)} by itself, because other packages would have all of its files. No package changed. Leave out the package that takes them over.`,
    ),
  };
}

const busy = /^E: (?:Could not get lock|Unable to (?:acquire|lock)) /mu;
const interrupted = /^E: dpkg was interrupted/mu;
const lateReason = 'The time to start the change was over. No package changed.';

/** Why nothing ran, when apt ended before it asked for the check. */
async function explain(
  reader: Reader,
  { late, messages }: AptRun,
  { replan, steps }: { replan: () => Promise<Step[] | { blocked: string }>; steps: Step[] },
): Promise<TransactionResult<never>> {
  if (late) {
    return { kind: 'blocked', reason: lateReason };
  }
  if (interrupted.test(messages)) {
    const reason =
      'An earlier dpkg command on the Node was interrupted. Repair it there with "dpkg --configure -a".';
    return { kind: 'blocked', reason };
  }
  if (busy.test(messages)) {
    const reason = 'Another package tool is working on the Node. Try again when it has finished.';
    return { kind: 'blocked', reason };
  }
  // The texts of apt differ by release, so look for what changed since the plan instead.
  const moved = await drift(reader, steps);
  if (typeof moved === 'string') {
    return stale(moved);
  }
  const now = await replan();
  if (!Array.isArray(now)) {
    return stale(now.blocked);
  }
  return Bun.deepEquals(
    now.filter((step) => step.action !== null),
    steps,
  )
    ? {
        kind: 'blocked',
        reason:
          'Apt did not start the change, although nothing changed since the plan. A download may have failed, or its configuration may only simulate. Try "apt-get --download-only install" on the Node.',
      }
    : { kind: 'stale', reason: 'Packages or their candidates changed since the plan.' };
}

type Reported<S> = Extract<TransactionResult<S>, { kind: 'applied' }>['results'][number];

/** The record of a package that is now as its step intended. */
type StateOf<S> = (step: Step, row: Package) => S | null;

/** Adopt, release and hand back. The packages stay as they are, so apt and its lock are not needed. */
async function settleRecords<S>(
  reader: Reader,
  { stateOf, steps }: { stateOf: StateOf<S>; steps: Step[] },
): Promise<TransactionResult<S>> {
  const listing = await readPackages(
    reader,
    steps.map((step) => step.key),
  );
  if (!listing) {
    return { kind: 'blocked', reason: 'Cannot read the dpkg package database.' };
  }
  const { packages } = listing;
  // Unfinished work of dpkg does not matter here. A handback is the way out of it.
  const moved = movedSince(steps, packages);
  if (moved) {
    return stale(moved);
  }
  const rows = new Map(packages.map((row) => [row.key, row]));
  const results = steps.map((step): Reported<S> => {
    const row = rows.get(step.key)!;
    return { after: snapshot(row), key: step.key, outcome: 'verified', state: stateOf(step, row) };
  });
  return { kind: 'applied', results };
}

/** The state of a package in one text, to compare two listings. */
export const seen = (row: Package | undefined) =>
  row && !isAbsent(row) ? `${row.status} ${row.version}` : 'missing';

/** Name the packages that are not steps and differ from the listing under the lock. */
function others(before: Package[], after: Package[], steps: Step[]) {
  const reviewed = new Set(steps.map((step) => step.key));
  const [was, is] = [before, after].map((rows) => new Map(rows.map((row) => [row.key, row])));
  const differing = [...new Set([...was!.keys(), ...is!.keys()])].filter(
    (key) => !reviewed.has(key) && seen(was!.get(key)) !== seen(is!.get(key)),
  );
  const names = differing.map((key) => {
    const row = is!.get(key);
    if (!row || isAbsent(row)) {
      return `${key} (missing)`;
    }
    return `${key} (${row.installed ? row.version : row.status})`;
  });
  return names.length
    ? brief(`Changed outside the plan, by this change or by another package tool: ${some(names)}.`)
    : undefined;
}

/** Whether a package is now as its step intended. */
function isDone(step: Step, row: Package) {
  if (!changesPackage(step)) {
    return isUnchanged(step, row);
  }
  const { architecture, installed, version } = row;
  return step.proposed === null
    ? isAbsent(row)
    : installed && Bun.deepEquals({ architecture, version }, step.proposed);
}

/** What dpkg shows for each planned package after apt ended, whatever apt reported. */
async function report<S>(
  reader: Reader,
  before: Package[],
  { stateOf, steps }: { stateOf: StateOf<S>; steps: Step[] },
): Promise<TransactionResult<S>> {
  const listing = await readPackages(
    reader,
    steps.map((step) => step.key),
  );
  if (!listing) {
    throw new Error('Cannot read the dpkg package database');
  }
  const rows = new Map(listing.packages.map((row) => [row.key, row]));
  // A hook of the Node that runs after the check can still stop apt.
  const refused = steps
    .filter(changesPackage)
    .every((step) => isUnchanged(step, rows.get(step.key)!));
  const results = steps.map((step): Reported<S> => {
    const { key } = step;
    if (refused && !changesPackage(step)) {
      const reason = 'Apt changed no package of this plan. This record stays as it was.';
      return { key, outcome: 'failed', reason };
    }
    const row = rows.get(key)!;
    const { version } = row;
    if (isDone(step, row)) {
      return { after: snapshot(row), key, outcome: 'verified', state: stateOf(step, row) };
    }
    const reason = isUnchanged(step, row)
      ? 'Apt did not change this package.'
      : `dpkg left this package ${row.status}${version ? ` at ${version}` : ''}. Check the logs of apt on the Node.`;
    return { key, outcome: 'failed', reason };
  });
  const reason = others(before, listing.packages, steps);
  return { kind: 'applied', results, ...(reason ? { reason } : {}) };
}

export type Patience = { everyMs: number; forMs: number };

/**
 * Carry out the planned steps, or change nothing. Apt gets those that change a package as one
 * transaction. The others count only if that one changes something and leaves their packages alone.
 */
export async function transact<S>(
  reader: Reader,
  runApt: RunApt,
  {
    native,
    patience,
    replan,
    recheckPaths,
    requested,
    startWithin,
    stateOf,
    steps,
  }: {
    native: string;
    /** How long to wait for a lock that another package tool holds. */
    patience: Patience;
    /** The planner again, for a change that apt itself met first. */
    replan: () => Promise<Step[] | { blocked: string }>;
    /** Reviewed transactions check paths here. The update task already replans under this lock. */
    recheckPaths?: () => Promise<string | undefined>;
    /** The steps to name to apt. It chooses the others. */
    requested: (step: Step) => boolean;
    startWithin: number;
    stateOf: StateOf<S>;
    steps: Step[];
  },
): Promise<TransactionResult<S>> {
  const startBefore = performance.now() + startWithin;
  const due = steps.filter(changesPackage);
  if (!due.length) {
    return settleRecords(reader, { stateOf, steps });
  }
  const operands = due
    .filter(requested)
    .map(({ key, proposed }) =>
      proposed === null ? `${key}-` : `${key}=${target.parse(proposed).version}`,
    );
  let refused: Refusal | undefined;
  let before: Package[] | undefined;
  const attempt = async () =>
    runApt(operands, {
      check: async (list) => {
        const problem = await recheckPaths?.();
        if (problem) {
          refused = { kind: 'blocked', reason: problem };
          return false;
        }
        const judged = await judge(reader, list, { native, steps });
        if (!Array.isArray(judged)) {
          refused = judged;
        } else if (performance.now() < startBefore) {
          before = judged;
        }
        return before !== undefined;
      },
      startWithin: startBefore - performance.now(),
    });
  // Apt has its own wait for the lock of dpkg only, not for the one of its downloads.
  const giveUp = performance.now() + patience.forMs;
  let run = await attempt();
  while (!run.asked && !run.late && busy.test(run.messages) && performance.now() < giveUp) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(patience.everyMs);
    // eslint-disable-next-line no-await-in-loop
    run = await attempt();
  }
  if (before) {
    return report(reader, before, { stateOf, steps });
  }
  if (refused) {
    return refused;
  }
  return explain(reader, run.asked ? { ...run, late: true } : run, { replan, steps });
}
