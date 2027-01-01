import { existsSync, readdirSync } from 'node:fs';

import type { Attempt } from '@handspike/api/changes.js';
import type { Run, Withdrawn } from '@handspike/api/tasks.js';

import { acceptApply, advanceApply, collectApply, readAttempt, withdrawApply } from './changes.js';
import { allowsNode } from './fleet.js';
import type { ConfiguredSchedule } from './fleet.js';
import { reasons } from './owed.js';
import type { Work } from './owed.js';
import { acceptRun, advanceRun, collectRun, unnamed, withdrawRun } from './runs.js';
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
  const troubled = new Set<string>();

  /** Pass over a recipe whose state cannot be read or saved, so that the others go on. */
  function trouble(recipe: string, error: unknown) {
    if (lifetime.closed) {
      throw error;
    }
    if (!troubled.has(recipe)) {
      troubled.add(recipe);
      warn(
        `Cannot read or save the work of recipe ${recipe}. Check its files in the Hub directory.`,
      );
    }
  }

  function recipes() {
    const files = existsSync(dir) ? readdirSync(dir) : [];
    return new Set(
      files.flatMap((f) => /^(?:runs-(?=.*l$)|changes-(?=.*n$))(.+)\.jsonl?$/u.exec(f)?.[1] ?? []),
    );
  }
  function jobs(): Job[] {
    const all: Job[] = [];
    for (const recipe of recipes()) {
      try {
        const mine: Job[] = runs
          .owed(recipe)
          .map(({ entry, key, work }) => ({ key, kind: 'run', node: entry.node, recipe, work }));
        for (const [key, work] of Object.entries(journals.read(recipe).work)) {
          const { node } = readAttempt(context, recipe, key);
          mine.push({ key, kind: 'apply', node, recipe, work });
        }
        all.push(...mine);
      } catch (error) {
        trouble(recipe, error);
      }
    }
    return all.toSorted((a, b) => a.work.order - b.work.order);
  }
  const nextOrder = () => Math.max(0, ...jobs().map((j) => j.work.order)) + 1;

  /** Withdraw the runs that a later time of their schedule replaced or a wrong clock decided. */
  function tidyRecipe(recipe: string) {
    const limit = now() + aheadBy;
    const isAhead = (due: string) => Date.parse(due) > limit;
    const owed = runs.owed(recipe);
    // The last task first, so that none ends as skipped because an earlier one ended.
    for (const { entry, key, work } of owed.toReversed()) {
      const { node, trigger } = entry;
      if (trigger.kind !== 'schedule' || work.withdrawn) {
        continue;
      }
      const place = { key, recipe };
      // A time that is itself withdrawn or false replaces nothing.
      const later = ({ entry: e, work: w }: (typeof owed)[number]) =>
        e.node === node &&
        e.trigger.kind === 'schedule' &&
        e.trigger.name === trigger.name &&
        w.order > work.order &&
        !w.withdrawn &&
        !isAhead(e.trigger.due);
      if (isAhead(trigger.due)) {
        const reason = 'The Hub’s clock was ahead when this time came.';
        withdrawRun(context, place, 'missed', reason);
      } else if (owed.some(later)) {
        withdrawRun(context, place, 'missed', 'A later time of this schedule replaced it.');
      }
    }
  }
  function tidy() {
    for (const recipe of recipes()) {
      try {
        tidyRecipe(recipe);
      } catch (error) {
        trouble(recipe, error);
      }
    }
  }

  const collect = async (job: Job) =>
    job.kind === 'run' ? collectRun(context, job) : collectApply(context, job);
  const advance = async (job: Job, on: WorkContext) =>
    job.kind === 'run' ? advanceRun(on, job) : advanceApply(on, job, reviewedOn.get(job.key));

  /**
   * Collect the results that this Node still holds. The Agent keeps only one, so nothing else may
   * act there first. Returns false when that has to wait.
   */
  async function collectFrom(node: string, failed: Set<string>) {
    for (;;) {
      const sent = jobs().find((j) => j.node === node && j.work.sent);
      if (!sent) {
        return true;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        if ((await collect(sent)) === 'away') {
          return false;
        }
        troubled.delete(sent.recipe);
      } catch (error) {
        failed.add(sent.recipe);
        trouble(sent.recipe, error);
        return false;
      }
    }
  }
  async function settleNode(
    node: string,
    { failed, on, through }: { failed: Set<string>; on: WorkContext; through: number },
  ) {
    const tried = new Set<string>();
    const blocked = new Set<string>();
    while (context.links().connection(node) && !lifetime.closed) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await collectFrom(node, failed))) {
        return;
      }
      // Later work of a blocked recipe would run out of order.
      const next = jobs().find(
        (j) =>
          j.node === node && j.work.order <= through && !tried.has(j.key) && !blocked.has(j.recipe),
      );
      if (!next) {
        return;
      }
      tried.add(next.key);
      try {
        // eslint-disable-next-line no-await-in-loop
        const progress = await advance(next, on);
        troubled.delete(next.recipe);
        if (progress === 'away') {
          return;
        }
        if (progress === 'blocked') {
          blocked.add(next.recipe);
        }
      } catch (error) {
        failed.add(next.recipe);
        blocked.add(next.recipe);
        trouble(next.recipe, error);
      }
    }
  }
  /**
   * Take the owed work of these Nodes as far as it goes now. Call it in a turn of the slot.
   * Returns the recipes whose work could not be saved.
   */
  async function pass(wanted?: ReadonlySet<string>, through = Infinity) {
    const failed = new Set<string>();
    if (!workspace) {
      return failed;
    }
    // Work that is already saved must go on when the schedules cannot be read or saved.
    await refresh().catch(() => {});
    tidy();
    const on = { ...context, workspace };
    const nodes = new Set(jobs().map((j) => j.node));
    // Every Node must end before the Hub starts other work, even when one of them cannot be saved.
    const ended = await Promise.allSettled(
      [...nodes]
        .filter((node) => !wanted || wanted.has(node))
        .map(async (node) => settleNode(node, { failed, on, through })),
    );
    const stopped = ended.find((result) => result.status === 'rejected');
    if (stopped) {
      throw stopped.reason;
    }
    return failed;
  }
  /** Carry out one request. It fails only when its own recipe could not be saved. */
  async function carryOut(recipe: string, nodes: ReadonlySet<string>, order: number) {
    if ((await pass(nodes, order)).has(recipe)) {
      throw new Error('Not saved');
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
        carryOut: async () => carryOut(request.recipe, nodes, order),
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
      await slot.turn(async () => carryOut(recipe, new Set([node]), order));
      const attempt = readAttempt(context, recipe, planId);
      if (attempt.outcome !== 'owed') {
        reviewedOn.delete(planId);
      }
      return present(attempt);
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
    /** Collect the results that connected Nodes still hold, before anything is sent to them. */
    async collectSent(node?: string) {
      const nodes = new Set(jobs().flatMap((j) => (j.work.sent ? [j.node] : [])));
      const wanted = [...nodes].filter(
        (n) => (!node || n === node) && context.links().connection(n),
      );
      await Promise.all(wanted.map(async (n) => collectFrom(n, new Set())));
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
    trouble,
    /** End the authority of a schedule on each Node that its list does not name. */
    withdrawUnnamed(recipe: string, schedule: Pick<ConfiguredSchedule, 'name' | 'nodes'>) {
      if (!schedule.nodes) {
        return;
      }
      // The last task first, so that none ends as skipped because an earlier one ended.
      for (const { entry, key, work } of runs.owed(recipe).toReversed()) {
        const { node, trigger } = entry;
        const mine = trigger.kind === 'schedule' && trigger.name === schedule.name;
        if (mine && !work.withdrawn && !allowsNode(schedule, node)) {
          withdrawRun(context, { key, recipe }, 'skipped', unnamed);
        }
      }
    },
  };
}
export type WorkQueue = ReturnType<typeof workQueue>;
