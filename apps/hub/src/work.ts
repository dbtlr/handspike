import { existsSync, readdirSync } from 'node:fs';

import type { Attempt } from '@handspike/api/changes.js';
import type { Run, Withdrawn } from '@handspike/api/tasks.js';

import {
  acceptApply,
  advanceApply,
  collectApply,
  readAttempt,
  replacedApplies,
  withdrawApply,
} from './changes.js';
import { reasons } from './owed.js';
import type { Work } from './owed.js';
import { acceptRun, advanceRun, collectRun, withdrawRun } from './runs.js';
import type { HubContext, WorkContext } from './runs.js';
import type { WorkSlot } from './slot.js';

type Job = { key: string; kind: 'apply' | 'run'; node: string; recipe: string; work: Work };
/** A due time further ahead of the clock than this was decided while the clock was wrong. */
export const aheadBy = 2 * 60 * 1000;

/**
 * Carry out every apply and run. Each is saved as owed first. A pass then takes the owed work of
 * each connected Node in the order it was requested, until the Node is away or nothing is left.
 */
export function workQueue({
  context,
  refresh,
  slot,
  warn,
  workspace,
}: {
  context: HubContext;
  /** Bring the schedules up to date, so that no pass starts work they no longer allow. */
  refresh: () => Promise<void>;
  slot: WorkSlot;
  warn: (message: string) => void;
  workspace: WorkContext['workspace'] | undefined;
}) {
  const { dir, journals, lifetime, now, runs } = context;
  /** The connection on which a reviewed plan was applied. A restart forgets it, as it should. */
  const reviewedOn = new Map<string, object>();
  let sweepWaits = false;

  function recipes() {
    const files = existsSync(dir) ? readdirSync(dir) : [];
    return new Set(
      files.flatMap((f) => /^(?:runs-(?=.*l$)|changes-(?=.*n$))(.+)\.jsonl?$/u.exec(f)?.[1] ?? []),
    );
  }
  function jobs(): Job[] {
    const all: Job[] = [];
    for (const recipe of recipes()) {
      for (const { entry, key, work } of runs.owed(recipe)) {
        all.push({ key, kind: 'run', node: entry.node, recipe, work });
      }
      for (const [key, work] of Object.entries(journals.read(recipe).work)) {
        const { node } = readAttempt(context, recipe, key);
        all.push({ key, kind: 'apply', node, recipe, work });
      }
    }
    return all.toSorted((a, b) => a.work.order - b.work.order);
  }
  const nextOrder = () => Math.max(0, ...jobs().map((j) => j.work.order)) + 1;

  /** Withdraw what newer requests replaced and what a wrong clock decided. */
  function tidy() {
    for (const recipe of recipes()) {
      const owed = runs.owed(recipe);
      // The last task first, so that none ends as skipped because an earlier one ended.
      for (const { entry, key, work } of owed.toReversed()) {
        const { node, trigger } = entry;
        if (trigger.kind !== 'schedule' || work.withdrawn) {
          continue;
        }
        const place = { key, recipe };
        const later = ({ entry: e, work: w }: (typeof owed)[number]) =>
          e.node === node &&
          e.trigger.kind === 'schedule' &&
          e.trigger.name === trigger.name &&
          w.order > work.order;
        if (Date.parse(trigger.due) > now() + aheadBy) {
          const reason = 'The Hub’s clock was ahead when this time came.';
          withdrawRun(context, place, 'missed', reason);
        } else if (owed.some(later)) {
          withdrawRun(context, place, 'missed', 'A later time of this schedule replaced it.');
        }
      }
      for (const { key, work } of replacedApplies(context, recipe)) {
        if (!work.withdrawn) {
          withdrawApply(context, { key, recipe }, 'A newer apply replaced it.');
        }
      }
    }
  }

  const collect = async (job: Job) =>
    job.kind === 'run' ? collectRun(context, job) : collectApply(context, job);
  const advance = async (job: Job, on: WorkContext) =>
    job.kind === 'run' ? advanceRun(on, job) : advanceApply(on, job, reviewedOn.get(job.key));

  async function settleNode(node: string, through: number, on: WorkContext) {
    const tried = new Set<string>();
    const blocked = new Set<string>();
    while (context.links().connection(node) && !lifetime.closed) {
      const mine = jobs().filter((j) => j.node === node);
      // The Agent keeps one result. Collect it before anything else can replace it.
      const sent = mine.find((j) => j.work.sent);
      if (sent) {
        // eslint-disable-next-line no-await-in-loop
        if ((await collect(sent)) === 'away') {
          return;
        }
        continue;
      }
      // Later work of a blocked recipe would run out of order.
      const next = mine.find(
        (j) => j.work.order <= through && !tried.has(j.key) && !blocked.has(j.recipe),
      );
      if (!next) {
        return;
      }
      tried.add(next.key);
      // eslint-disable-next-line no-await-in-loop
      const progress = await advance(next, on);
      if (progress === 'away') {
        return;
      }
      if (progress === 'blocked') {
        blocked.add(next.recipe);
      }
    }
  }
  /** Take the owed work of these Nodes as far as it goes now. Call it in a turn of the slot. */
  async function pass(wanted?: ReadonlySet<string>, through = Infinity) {
    if (!workspace) {
      return;
    }
    // Work that is already saved must go on when the schedules cannot be read or saved.
    await refresh().catch(() => {});
    tidy();
    const nodes = new Set(jobs().map((j) => j.node));
    // Every Node must end before the Hub starts other work, even when one of them cannot be saved.
    const ended = await Promise.allSettled(
      [...nodes]
        .filter((node) => !wanted || wanted.has(node))
        .map(async (node) => settleNode(node, through, { ...context, workspace })),
    );
    const failed = ended.find((result) => result.status === 'rejected');
    if (failed) {
      throw failed.reason;
    }
  }
  /** Continue owed work on every connected Node that has any. */
  async function sweep() {
    try {
      if (sweepWaits || !jobs().some((j) => context.links().connection(j.node))) {
        return;
      }
      sweepWaits = true;
      await slot.turn(async () => {
        // A Node that returns from here on needs a sweep of its own.
        sweepWaits = false;
        await pass();
      });
    } catch {
      if (!lifetime.closed) {
        warn('Cannot continue owed work. Check Hub storage.');
      }
    }
  }
  /** Say why an entry is still owed. Whether its Node is connected is only true when read. */
  function present<E extends Attempt | Run>(entry: E): E {
    const away = entry.outcome === 'owed' && !context.links().connection(entry.node);
    if (!away || entry.reason?.endsWith(reasons.withdrawn)) {
      return entry;
    }
    return { ...entry, reason: entry.steps.length ? reasons.dropped : reasons.absent };
  }

  return {
    /** Save a run. `carryOut` takes it as far as it goes and must be called in a turn. */
    accept(request: Parameters<typeof acceptRun>[2]) {
      const order = nextOrder();
      const { id, nodes } = acceptRun(context, order, request);
      return {
        carryOut: async () => pass(nodes, order),
        entries: () =>
          runs
            .entries(request.recipe)
            .filter((e): e is Run => e.kind === 'run' && e.id === id)
            .map(present),
      };
    },
    /** Save an apply, wait for its turn and return the attempt, which may still be owed. */
    async apply(recipe: string, planId: string) {
      const place = { key: planId, recipe };
      const order = nextOrder();
      const { node, reviewed } = acceptApply(context, order, place);
      const connection = context.links().connection(node);
      if (reviewed && connection) {
        reviewedOn.set(planId, connection);
      }
      await slot.turn(async () => pass(new Set([node]), order));
      reviewedOn.delete(planId);
      return present(readAttempt(context, recipe, planId));
    },
    cancel(recipe: string, id: string, node?: string): Withdrawn {
      const owed = jobs().filter(
        (j) =>
          j.recipe === recipe &&
          (!node || node === j.node) &&
          (j.kind === 'apply' ? j.key === id : j.key.startsWith(`${id}/`)),
      );
      if (!owed.length) {
        throw new Error('Nothing owed');
      }
      const reason = 'Cancelled by an operator.';
      // The last task first, so that none ends as skipped because an earlier one ended.
      for (const job of owed.toReversed()) {
        if (job.kind === 'run') {
          withdrawRun(context, job, 'cancelled', reason);
        } else {
          withdrawApply(context, job, reason);
        }
      }
      const entries = owed.flatMap((job) => {
        const entry =
          job.kind === 'apply' ? readAttempt(context, recipe, id) : runs.get(recipe, job.key);
        return entry && entry.kind !== 'schedule' ? [present(entry)] : [];
      });
      return { entries, recipe };
    },
    /** Finish what a Node has not answered yet, before a refresh or a plan is sent to it. */
    async collectSent() {
      const nodes = jobs().flatMap((j) => (j.work.sent ? [j.node] : []));
      if (nodes.length) {
        await pass(new Set(nodes));
      }
    },
    present,
    /** End the authority of a schedule that changed or was removed. */
    revoke(recipe: string, schedule: string, reason: string) {
      for (const { entry, key } of runs.owed(recipe).toReversed()) {
        if (entry.trigger.kind === 'schedule' && entry.trigger.name === schedule) {
          withdrawRun(context, { key, recipe }, 'skipped', reason);
        }
      }
    },
    sweep,
  };
}
export type WorkQueue = ReturnType<typeof workQueue>;
