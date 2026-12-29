import type { Step, TransactionResult } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { isAbsent, readPackages, snapshot, some } from './apt-native.js';
import type { Package, Reader } from './apt-native.js';

export const target = z.strictObject({ architecture: z.string(), version: z.string() });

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

/** One entry of the list: what is installed now, and what apt would leave. */
type Entry = { from: string | null; key: string; to: z.infer<typeof target> | null };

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
      from: from === '-' ? null : from!,
      key,
      to: removes ? null : { architecture, version: version! },
    });
  }
  return { changes, configured };
}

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

/** Whether dpkg still shows this package as it was reviewed. A missing one has no architecture. */
function isUnchanged(step: Step, row: Package) {
  const { data } = z.looseObject({ architecture: z.string() }).safeParse(step.before);
  const now = snapshot(row);
  return (
    data !== undefined &&
    Bun.deepEquals(row.version ? now : { ...now, architecture: data.architecture }, data)
  );
}

/** Say how the packages on the Node differ from the ones that were reviewed. */
async function drift(reader: Reader, steps: Step[]) {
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
    return `dpkg has unfinished work since the review: ${some(unfinished.map((row) => `${row.key} (${row.status})`))}.`;
  }
  const rows = new Map(packages.map((row) => [row.key, row]));
  const moved = steps.filter((step) => !isUnchanged(step, rows.get(step.key)!));
  return moved.length
    ? `Changed on the Node since the review: ${some(moved.map((step) => step.key))}.`
    : undefined;
}

/**
 * Say how the transaction that apt is about to start differs from the reviewed steps. The list of
 * apt shows neither holds nor packages that only wait for a trigger, so dpkg is read again.
 */
async function difference(
  reader: Reader,
  list: string,
  { native, steps }: { native: string; steps: Step[] },
) {
  const moved = await drift(reader, steps);
  if (moved) {
    return moved;
  }
  const read = readList(list, native);
  if (!read) {
    return 'The list of apt cannot be read in full.';
  }
  const reviewed = new Map(steps.map((step) => [step.key, step]));
  const { changes, configured } = read;
  const other = [
    ...[...changes.values()]
      .filter((entry) => !reviewed.has(entry.key) || !isAs(reviewed.get(entry.key)!, entry))
      .map(wording),
    ...steps.filter(({ key }) => !changes.has(key)).map(({ key }) => `leave ${key} as it is`),
    ...[...configured].filter((key) => !changes.has(key)).map((key) => `finish ${key}`),
  ];
  return other.length ? `Apt would now ${some(other, '; ')}, unlike the review.` : undefined;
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
    const reason = 'Another package tool is working on the Node. Plan again when it has finished.';
    return { kind: 'blocked', reason };
  }
  // The texts of apt differ by release, so look for what changed since the review instead.
  const moved = await drift(reader, steps);
  if (moved) {
    return { kind: 'stale', reason: moved };
  }
  const now = await replan();
  if (!Array.isArray(now)) {
    return { kind: 'stale', reason: now.blocked };
  }
  return Bun.deepEquals(
    now.filter((step) => step.action !== null),
    steps,
  )
    ? {
        kind: 'blocked',
        reason:
          'Apt did not start the change, although nothing changed since the review. A download may have failed, or its configuration may only simulate. Try "apt-get --download-only install" on the Node.',
      }
    : { kind: 'stale', reason: 'Packages or their candidates changed since the review.' };
}

type Reported<S> = Extract<TransactionResult<S>, { kind: 'applied' }>['results'][number];

/** What dpkg shows for each reviewed package after apt ended, whatever apt reported. */
async function report<S>(reader: Reader, steps: Step[], stateOf: (step: Step) => S | null) {
  const listing = await readPackages(
    reader,
    steps.map((step) => step.key),
  );
  if (!listing) {
    throw new Error('Cannot read the dpkg package database');
  }
  const rows = new Map(listing.packages.map((row) => [row.key, row]));
  return steps.map((step): Reported<S> => {
    const { key } = step;
    const row = rows.get(key)!;
    const { architecture, installed, version } = row;
    if (installed && Bun.deepEquals({ architecture, version }, step.proposed)) {
      return { after: snapshot(row), key, outcome: 'verified', state: stateOf(step) };
    }
    const reason = isUnchanged(step, row)
      ? 'Apt did not change this package.'
      : `dpkg left this package ${row.status}${version ? ` at ${version}` : ''}. Check the logs of apt on the Node.`;
    return { key, outcome: 'failed', reason };
  });
}

export type Patience = { everyMs: number; forMs: number };

/** Carry out the reviewed steps as one apt transaction, or change nothing. */
export async function transact<S>(
  reader: Reader,
  runApt: RunApt,
  {
    native,
    patience,
    replan,
    selected,
    startWithin,
    stateOf,
    steps,
  }: {
    native: string;
    /** How long to wait for a lock that another package tool holds. */
    patience: Patience;
    /** The planner again, for a change that apt itself met first. */
    replan: () => Promise<Step[] | { blocked: string }>;
    /** The steps that a group asks for. Apt chooses the others. */
    selected: (step: Step) => boolean;
    startWithin: number;
    /** The record of a package that was changed as reviewed. */
    stateOf: (step: Step) => S | null;
    steps: Step[];
  },
): Promise<TransactionResult<S>> {
  const startBefore = performance.now() + startWithin;
  const operands = steps
    .filter(selected)
    .map((step) => `${step.key}=${target.parse(step.proposed).version}`);
  let refused: string | undefined;
  let allowed = false;
  const attempt = async () =>
    runApt(operands, {
      check: async (list) => {
        refused = await difference(reader, list, { native, steps });
        allowed = refused === undefined && performance.now() < startBefore;
        return allowed;
      },
      startWithin: startBefore - performance.now(),
    });
  let run = await attempt();
  // Apt has its own wait for the lock of dpkg only, not for the one of its downloads.
  const giveUp = performance.now() + patience.forMs;
  while (!run.asked && !run.late && busy.test(run.messages) && performance.now() < giveUp) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(patience.everyMs);
    // eslint-disable-next-line no-await-in-loop
    run = await attempt();
  }
  if (allowed) {
    return { kind: 'applied', results: await report(reader, steps, stateOf) };
  }
  if (refused !== undefined) {
    return { kind: 'stale', reason: refused.slice(0, 512) };
  }
  return explain(reader, run.asked ? { ...run, late: true } : run, { replan, steps });
}
