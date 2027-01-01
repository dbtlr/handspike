import { defineTasks } from '@handspike/api/recipe.js';
import type { Item, ItemResult, Step, TaskContext } from '@handspike/api/recipe.js';
import { z } from 'zod';

import { assess, objection, plan, state, managedPackages } from './apt-changes.js';
import {
  compare,
  input,
  isAbsent,
  readCandidates,
  readPackages,
  selectedBy,
  snapshot,
  some,
} from './apt-native.js';
import type { Package, Reader } from './apt-native.js';
import { obstacle, readDeferred, readSiblings, simulateChanges } from './apt-simulation.js';
import { sources as reviewSources } from './apt-sources.js';
import { seen, target, transact } from './apt-transaction.js';
import type { Patience, RunApt } from './apt-transaction.js';

const selection = z
  .strictObject({
    groups: z.array(z.string().min(1)).min(1).optional(),
    packages: input.shape.packages.min(1).optional(),
  })
  .refine(({ groups, packages }) => !groups || !packages);
type Selection = z.infer<typeof selection>;
type Context = TaskContext<z.infer<typeof input>, z.infer<typeof state>, object>;

/** What an item proposes: its own version, and every other package that apt would upgrade with it. */
const proposal = target.extend({ also: z.record(z.string(), target) });

type Facts = {
  /** The packages that this run covers. */
  chosen: string[];
  /** The upgrades that apt defers on this machine, read once and only when one is phased. */
  deferred: () => ReturnType<typeof readDeferred>;
  managed: ReturnType<typeof managedPackages>;
  native: string;
  packages: Package[];
  rows: Map<string, Package>;
  wanted: Map<string, string[]>;
};
type Blocked = { blocked: string };

/** Fit a public reason, because one that is too long would discard the whole answer. */
const brief = (reason: string, note = '') => `${reason.slice(0, 512 - note.length)}${note}`;

/** Read the Node and what this run covers, or say why no package of it may change. */
async function readNode(
  reader: Reader,
  { groups, managed: all, otherGroups, schedule, scheduleNamesNode }: Context,
  { groups: named, packages: listed }: Selection,
): Promise<Facts | Blocked> {
  // An older SDK does not tell whether the schedule names this Node. That refuses too.
  if (schedule && !scheduleNamesNode) {
    return {
      blocked: `The schedule ${schedule} does not name this Node. Name it in "on" to upgrade packages with apt.`,
    };
  }
  const unknown = named?.filter((n) => !Object.hasOwn(groups, n) && !otherGroups.includes(n));
  if (unknown?.length) {
    return { blocked: brief(`Unknown group: ${some(unknown)}.`) };
  }
  const review = await reviewSources(reader, groups, all);
  if (review) {
    if ('blocked' in review) {
      return { blocked: review.blocked };
    }
    if (!review.step) {
      // Only packages keep the dropped sources, and the plan that uninstalls them can stop too.
      const uninstall = await plan(reader, { groups, handBack: false, managed: all });
      if ('blocked' in uninstall) {
        return { blocked: brief(uninstall.blocked) };
      }
    }
    const [dropped] = review.dropped;
    return {
      blocked: dropped
        ? `No group declares the source ${dropped} any more. Preview a plan for this Node and apply it first.`
        : 'Review and refresh the apt source before requesting upgrades.',
    };
  }
  const managed = managedPackages(all);
  const listing = await readPackages(reader, [...(listed ?? []), ...Object.keys(managed)]);
  if (!listing) {
    return { blocked: 'Cannot read the dpkg package database.' };
  }
  const { native, packages } = listing;
  const problem = await obstacle(reader, packages);
  if (problem) {
    return { blocked: brief(problem) };
  }
  const wanted = selectedBy(groups, native);
  const chosen = listed
    ? listed.map((name) => (name.includes(':') ? name : `${name}:${native}`))
    : Object.keys(managed).filter(
        (key) => !named || wanted.get(key)?.some((group) => named.includes(group)),
      );
  let deferred: ReturnType<typeof readDeferred> | undefined;
  return {
    chosen: [...new Set(chosen)].toSorted(),
    deferred: async () => (deferred ??= readDeferred(reader, native)),
    managed,
    native,
    packages,
    rows: new Map(packages.map((row) => [row.key, row])),
    wanted,
  };
}

/** An item, and the steps of its transaction when it may run. */
type Proposed = { item: Item; steps?: (Step & { proposed: z.infer<typeof target> })[] };

/** Work out what apt would do for one package, and whether this task may let it. */
async function propose(reader: Reader, facts: Facts, key: string): Promise<Proposed> {
  const { managed, native, rows, wanted } = facts;
  const row = rows.get(key)!;
  const base = { action: null, before: snapshot(row), key };
  const hold = (reason: string): Proposed => ({ item: { ...base, held: true, reason } });
  const record = Object.hasOwn(managed, key) ? managed[key] : undefined;
  const sources = wanted.get(key);
  if (!record) {
    return hold('Not managed on this Node. Review a plan first.');
  }
  if (!sources) {
    return hold('No group selects it any more. Review a plan.');
  }
  if (isAbsent(row)) {
    return hold('Not installed. Review a plan to restore it.');
  }
  const { complete, found } = await readCandidates(reader, [key], native);
  const offer = complete ? await assess(reader, row, found.get(key)) : undefined;
  if (!offer) {
    return hold('Cannot read or compare the version that apt offers.');
  }
  if (offer.note) {
    return hold(offer.note);
  }
  if (!offer.newer) {
    // After an upgrade whose result was lost, this corrects the managed record.
    const settled = { ...record, sources, version: row.version! };
    return { item: { ...base, reason: 'Already at the offered version.', state: settled } };
  }

  const waits = (why: string) => hold(`The upgrade to ${offer.newer} waits. ${why}`);
  const changes = await simulateChanges(reader, native, rows, [key]);
  if ('blocked' in changes) {
    return waits(changes.blocked);
  }
  const keys = [...changes.keys()].toSorted();
  const isOwn = (other: string) => Object.hasOwn(managed, other) && wanted.has(other);
  const siblings = await readSiblings(reader, native, changes, isOwn);
  const added = keys.filter((other) => changes.get(other)!.action === 'install');
  const objections = keys.flatMap((other) => {
    const why = added.includes(other)
      ? undefined
      : objection(other, changes.get(other)!, {
          essential: new Set(),
          outside: Object.hasOwn(managed, other) ? 'no group selects' : 'is not managed',
          row: rows.get(other)!,
          selected: isOwn(other),
          sibling: siblings.has(other),
        });
    return why ? [why] : [];
  });
  if (added.length || objections.length) {
    const versions = added.map((other) => `${other} ${changes.get(other)!.after!.version}`);
    return waits(
      [
        ...(added.length
          ? [`It needs new packages: ${versions.join(', ')}. Review them with "handspike plan".`]
          : []),
        ...(objections.length ? [`Apt would ${some(objections, '; ')}.`] : []),
      ].join(' '),
    );
  }

  // Naming a package overrides its phasing, and so does needing it.
  const offers = await readCandidates(reader, keys, native);
  const phased = keys.filter((other) => offers.found.get(other)?.phased);
  const deferred = phased.length ? await facts.deferred() : new Set<string>();
  if (!offers.complete || !deferred) {
    return waits('Cannot read which upgrades apt defers.');
  }
  // Apt tells the phase of its candidate alone. A Node can let it take another version.
  const foreign = keys.filter(
    (other) => offers.found.get(other)?.version !== changes.get(other)!.after!.version,
  );
  if (foreign.length) {
    return waits(`Apt would take versions that it does not offer: ${some(foreign)}.`);
  }
  const later = phased.filter((other) => deferred.has(other));
  if (later.length) {
    return waits(`Released in phases and not offered to this machine yet: ${some(later)}.`);
  }

  const steps = keys.map((other) => ({
    action: 'upgrade',
    before: snapshot(rows.get(other)!),
    key: other,
    proposed: changes.get(other)!.after!,
    reason: `For the upgrade of ${key}.`,
  }));
  const others = steps.filter((step) => step.key !== key);
  const names = others.map((step) =>
    Object.hasOwn(managed, step.key) ? step.key : `${step.key} (unmanaged)`,
  );
  return {
    item: {
      ...base,
      action: 'upgrade',
      privileged: true,
      proposed: {
        ...changes.get(key)!.after!,
        also: Object.fromEntries(others.map((step) => [step.key, step.proposed])),
      },
      reason: `Apt offers ${offer.newer}.${names.length ? ` It also upgrades ${names.join(', ')}.` : ''}`,
    },
    steps,
  };
}

/** Whether the item still says what root found. Apt may only leave out others that it lists. */
function isAsPlanned(item: Item, now: Item) {
  const planned = proposal.safeParse(item.proposed);
  const { also, ...own } = proposal.parse(now.proposed);
  if (!planned.success) {
    return false;
  }
  const { also: listed, ...proposed } = planned.data;
  return (
    Bun.deepEquals(item.before, now.before) &&
    Bun.deepEquals(proposed, own) &&
    Object.entries(also).every(
      ([key, version]) => Object.hasOwn(listed, key) && Bun.deepEquals(listed[key], version),
    )
  );
}

type Result = ItemResult<z.infer<typeof state>>;
const unchanged = (reason: string): Result => ({
  outcome: 'failed',
  reason: reason.endsWith(' No package changed.')
    ? brief(reason)
    : brief(reason, ' No package changed.'),
});

const differs =
  'The package, its offer or what apt would change with it differs from the plan. Run the task again.';
/** The version in an item, which must look like one before it reaches a command. */
const versioned = z.looseObject({ version: z.string().regex(/^[0-9][a-zA-Z0-9.+:~-]*$/u) });

/**
 * Upgrade one package as root. The item comes from the recipe account, so nothing in it is trusted:
 * the Node is read again, every rule of the planner holds again, and the item can only narrow that.
 */
async function upgrade(
  reader: Reader,
  { patience, runApt }: { patience: Patience; runApt: RunApt },
  {
    context,
    item,
    options,
    startWithin,
  }: {
    context: Context;
    item: Item;
    options: Selection;
    startWithin: number;
  },
): Promise<Result> {
  const startBefore = performance.now() + startWithin;
  const look = async (): Promise<Blocked | (Proposed & { facts: Facts })> => {
    const facts = await readNode(reader, context, options);
    if ('blocked' in facts) {
      return facts;
    }
    return facts.chosen.includes(item.key)
      ? { facts, ...(await propose(reader, facts, item.key)) }
      : { blocked: 'This run does not cover the package.' };
  };
  type Look = Awaited<ReturnType<typeof look>>;
  /**
   * Another tool or an earlier item brought the package to the offered version. When its version is
   * not newer than in the plan, only the offer changed, or another tool downgraded the package.
   */
  const settled = async (now: Look): Promise<Result | undefined> => {
    if ('blocked' in now || now.item.state === undefined) {
      return undefined;
    }
    const row = now.facts.rows.get(item.key)!;
    const { data } = versioned.safeParse(item.before);
    return data && (await compare(reader, row.version!, data.version)) === 'newer'
      ? {
          after: { ...snapshot(row), upgradeCommandRan: false },
          outcome: 'verified',
          state: state.parse(now.item.state),
        }
      : undefined;
  };
  /** Why the upgrade that was planned must not run, or undefined. */
  const refusal = (now: Look) => {
    if ('blocked' in now) {
      return now.blocked;
    }
    if (now.steps) {
      return isAsPlanned(item, now.item) ? undefined : differs;
    }
    return now.item.state === undefined ? now.item.reason : differs;
  };

  if (item.action !== 'upgrade') {
    return unchanged('This task can only upgrade.');
  }
  const now = await look();
  const reason = refusal(now);
  if (reason !== undefined || 'blocked' in now || !now.steps) {
    return (await settled(now)) ?? unchanged(reason ?? differs);
  }
  const { facts, steps } = now;

  let stopped: string | undefined;
  /** Apt compares neither offers nor phases under its lock, so look once more when it has it. */
  const checked: RunApt = async (operands, { check, startWithin: left }) =>
    runApt(operands, {
      check: async (list) => {
        stopped = refusal(await look());
        return stopped === undefined && check(list);
      },
      startWithin: left,
    });
  const { managed, native, wanted } = facts;
  const ended = await transact<null>(reader, checked, {
    native,
    patience,
    replan: async () => {
      const again = await look();
      const blocked = refusal(again);
      return blocked === undefined && 'steps' in again
        ? again.steps
        : { blocked: blocked ?? differs };
    },
    requested: ({ key }) => key === item.key,
    startWithin: startBefore - performance.now(),
    stateOf: () => null,
    steps,
  });
  if (ended.kind !== 'applied') {
    return (await settled(await look())) ?? unchanged(stopped ?? ended.reason);
  }

  const listing = await readPackages(reader, [item.key]);
  if (!listing) {
    throw new Error('Cannot read the dpkg package database');
  }
  const after = new Map(listing.packages.map((row) => [row.key, row]));
  const recorded = (key: string, version: string) => ({
    ...managed[key]!,
    sources: wanted.get(key) ?? managed[key]!.sources,
    version,
  });
  const moved = new Map(steps.map((step) => [step.key, step.proposed.version]));
  const also = [...new Set([...facts.rows.keys(), ...after.keys()])]
    .filter((key) => key !== item.key && seen(facts.rows.get(key)) !== seen(after.get(key)))
    .toSorted()
    .map((key) => {
      const [was, is] = [facts.rows.get(key), after.get(key)];
      const change = {
        after: is ? snapshot(is) : null,
        before: was ? snapshot(was) : null,
        key,
      };
      const follows = is?.installed && is.version === moved.get(key) && Object.hasOwn(managed, key);
      return follows ? Object.assign(change, { state: recorded(key, is.version!) }) : change;
    });
  const own = ended.results.find((result) => result.key === item.key)!;
  const row = after.get(item.key)!;
  if (own.outcome !== 'verified') {
    const same = !also.length && seen(facts.rows.get(item.key)) === seen(row);
    return same ? unchanged(own.reason) : { also, outcome: own.outcome, reason: own.reason };
  }
  const unfinished = listing.packages
    .filter((other) => other.key !== item.key && !other.installed && !isAbsent(other))
    .map((other) => `${other.key} (${other.status})`);
  return {
    after: {
      ...z.record(z.string(), z.json()).parse(own.after),
      ...(unfinished.length ? { unfinished } : {}),
      upgradeCommandRan: true,
    },
    also,
    outcome: 'verified',
    state: recorded(item.key, steps.find((step) => step.key === item.key)!.proposed.version),
  };
}

/** Upgrade managed packages on request or for a schedule, each in a transaction of its own. */
export function aptTasks(
  reader: Reader,
  runApt: RunApt,
  patience: Patience = { everyMs: 1000, forMs: 60_000 },
) {
  return defineTasks({
    input,
    settings: z.strictObject({}),
    state,
    tasks: {
      update: {
        apply: async (item, context, options, { startWithin }) =>
          upgrade(reader, { patience, runApt }, { context, item, options, startWithin }),
        input: selection,
        async plan(context, options) {
          const facts = await readNode(reader, context, options);
          if ('blocked' in facts) {
            return facts;
          }
          const items: Item[] = [];
          for (const key of facts.chosen) {
            // Serial for the same reason as a plan: many apt processes would crowd a small Node.
            // eslint-disable-next-line no-await-in-loop
            items.push((await propose(reader, facts, key)).item);
          }
          return items;
        },
      },
    },
  });
}
