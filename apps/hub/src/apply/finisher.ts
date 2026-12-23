import { describePlanRefusal } from '@handspike/api/describe.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';

import { behindStore } from '../database/behind.js';
import type { BehindReason } from '../database/behind.js';
import { networkHold } from '../database/network-hold.js';
import { runStore } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { applyLocked, markPlan, settleOwed, settleRuns, stateMoved } from './apply.js';
import type { ApplyContext } from './apply.js';
import { nothingOwed, onlyStartsChecks, planNode, workOf } from './plan.js';
import { takePushLock } from './push-lock.js';

// The report path of the apply: after the Hub records a report from a Node that is
// behind, it finishes the apply. It holds the Node's push lock from the check that no run is in
// progress until it has cleared, marked, or pushed, and reads when runs ended only from its own run
// records, never from the report. After any run of the Node ends, it pushes nothing until half the
// Node's check-in interval has passed since the Hub recorded that end, counted to the time it heard
// the report. An apply whose push never reached the Agent after that end is not held by the wait:
// none of it was carried out, so the Hub finishes it at the Node's next report. After a run that left
// work whose outcome is unknown and that may still go on, the finisher pushes nothing until an operator
// settles it, as `unknownOutcome` says, or applies and the push does not arrive. A file or a setting
// that was cut off holds nothing: the next run looks at it first.

// Why a Node is behind when the Agent was sent nothing, or did not take it.
const unsent: ReadonlySet<BehindReason> = new Set([
  'not-at-hub-version',
  'unanswered-run',
  'unreached',
]);

/** How long the finisher waits for a plan before it lets go of the Node's lock. */
export const defaultPlanBoundMs = 30_000;

/** How long `stop` waits for the work in flight. Loom ends a signalled action after 500 ms. */
export const defaultStopBoundMs = 200;

/** The result of `work`, or `undefined` when `ms` pass first. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  const timer = Promise.withResolvers<undefined>();
  const handle = setTimeout(() => {
    timer.resolve(undefined);
  }, ms);
  try {
    return await Promise.race([work, timer.promise]);
  } finally {
    clearTimeout(handle);
  }
}

export type FinisherContext = ApplyContext & {
  /** The Hub's own version: it pushes only to an Agent whose last report names it. */
  readonly version: string;
  readonly warn: (message: string) => void;
  /** Tests give a shorter bound for a plan; `defaultPlanBoundMs` otherwise. */
  readonly planBoundMs?: number;
  /** Tests give a plan that never returns; `planNode` otherwise. */
  readonly planNode?: typeof planNode;
  /** Tests give a shorter bound for `stop`; `defaultStopBoundMs` otherwise. */
  readonly stopBoundMs?: number;
};

export type Finisher = {
  /**
   * Finishes the apply for `node` after `report` was recorded. Never rejects: what goes wrong is
   * warned. A Node that is not behind, or that has a run in progress or another pusher, is left
   * as it is.
   */
  afterReport: (node: NodeIdentity, report: Report) => Promise<void>;
  /**
   * Waits for the work in flight to end, for at most the stop bound; a report handed in after this
   * does nothing.
   */
  stop: () => Promise<void>;
};

export function applyFinisher(c: FinisherContext): Finisher {
  const behind = behindStore(c.database);
  const runs = runStore(c.database);
  const reports = lastReports(c.database);
  // The reason each Node was last warned of, so a steady refusal warns once, not at every report.
  const warned = new Map<NodeIdentity, string>();
  const inFlight = new Set<Promise<void>>();
  let stopped = false;

  function warnOnce(node: NodeIdentity, message: string): void {
    if (warned.get(node) !== message) {
      warned.set(node, message);
      c.warn(message);
    }
  }

  // The mark of work that came up since `last` ended and never reached the Agent: the Node is behind
  // for that work, not for the run. A mark for the run that ended is none: the Agent had taken it.
  function unsentSince(node: NodeIdentity, last: { run: RunIdentity; endedAt: string }) {
    const held = behind.get(node);
    return held !== undefined &&
      unsent.has(held.reason) &&
      held.run !== last.run &&
      Date.parse(held.recordedAt) >= Date.parse(last.endedAt)
      ? held
      : undefined;
  }

  // Whether an operator applied since `last` left an outcome unknown. A stage that the Node missed is
  // no apply: its mark is `unreached` too, but names no run, as the mark of an unreached push does.
  function appliedSince(node: NodeIdentity, last: { run: RunIdentity; endedAt: string }): boolean {
    const held = unsentSince(node, last);
    return held !== undefined && (held.reason !== 'unreached' || held.run !== undefined);
  }

  // Whether the latest end of a run of `node` was recorded less than half of `report`'s check-in
  // interval before `heardAt`, when the Hub heard the report, and the run, when it was. The wait
  // does not hold a Node whose work since that end never reached the Agent.
  function inWait(node: NodeIdentity, report: Report, heardAt: number) {
    const last = runs.lastEnded(node);
    const waitMs = report.intervalSeconds * 500;
    if (last === undefined || heardAt - Date.parse(last.endedAt) >= waitMs) {
      return undefined;
    }
    return unsentSince(node, last) === undefined ? last : undefined;
  }

  // The plan for `node`, or `undefined` when it does not return in time: the caller then lets go
  // of the lock, and the Node is warned of once until a plan for it returns.
  async function planWithin(node: NodeIdentity) {
    const bound = c.planBoundMs ?? defaultPlanBoundMs;
    const planned = await within((c.planNode ?? planNode)(c, node, 'report'), bound);
    if (planned === undefined) {
      warnOnce(
        node,
        `The Hub gave up planning for Node ${node} after ${String(bound)} ms, and finishes no apply for it until a plan returns.`,
      );
    }
    return planned;
  }

  // Under the Node's push lock, which the caller holds.
  async function finishLocked(node: NodeIdentity, report: Report, heardAt: number): Promise<void> {
    if ((await settleRuns(c, node)) !== undefined || behind.get(node) === undefined) {
      return;
    }
    // Checked before planning: `pushRun` checks the version too, but only after the plan, and a
    // held plan would then be marked `held` at every report from an Agent the Hub cannot push to.
    if (reports.get(node)?.versions.agent !== c.version) {
      return;
    }
    const planned = await planWithin(node);
    if (planned === undefined) {
      return;
    }
    if (planned.kind === 'refused') {
      warnOnce(
        node,
        `The Hub cannot finish the apply for Node ${node}: ${describePlanRefusal(planned.refusal, node)}`,
      );
      return;
    }
    warned.delete(node);
    const { plan } = planned;
    // A plan of a state the Node has left decides nothing: the next report plans again.
    if (stateMoved(c, plan)) {
      return;
    }
    if (nothingOwed(plan)) {
      await applyLocked(c, plan);
      return;
    }
    const unknown = runs.unknownOutcome(node);
    if (unknown !== undefined && !appliedSince(node, unknown)) {
      const detail = `The outcome of ${unknown.operation} in run ${unknown.run} is unknown, so the Hub pushes nothing by itself. Check the Node, then apply again.`;
      const needsSudo = plan.held.some((entry) => entry.needsSudo);
      markPlan(c, plan, () => {
        behind.mark(node, 'incomplete', detail, unknown.run, c.now(), needsSudo, workOf(plan));
      });
      return;
    }
    // Drift checks to start are no work the Node is owed, and only an operator's apply sends them alone.
    if (onlyStartsChecks(plan)) {
      settleOwed(c, plan);
      return;
    }
    const ended = inWait(node, report, heardAt);
    if (ended !== undefined) {
      const left =
        ended.lacking > 0
          ? `ended with ${String(ended.lacking)} operation(s) failed or skipped`
          : 'ended with every operation completed, and changes remain';
      markPlan(c, plan, () => {
        if (plan.held.some((entry) => entry.needsSudo)) {
          const work = workOf(plan);
          behind.mark(node, 'held', 'The Node needs sudo.', ended.run, c.now(), true, work);
        } else {
          behind.mark(
            node,
            'incomplete',
            `Run ${ended.run} ${left}.`,
            ended.run,
            c.now(),
            false,
            workOf(plan),
          );
        }
      });
      return;
    }
    await applyLocked(c, plan);
  }

  async function finish(node: NodeIdentity, report: Report): Promise<void> {
    try {
      const heardAt = Date.parse(c.now());
      if (networkHold(c.database, node) || behind.get(node) === undefined) {
        // Read before the lock, so a report from a Node that is not behind never holds it.
        return;
      }
      const lock = takePushLock(c.pushLocks, node);
      if (lock === undefined) {
        return;
      }
      try {
        await finishLocked(node, report, heardAt);
      } finally {
        lock.release();
      }
    } catch (error) {
      try {
        c.warn(
          `The Hub could not finish the apply for Node ${node}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } catch {
        // A warning that cannot be written leaves nothing more to do.
      }
    }
  }

  return {
    afterReport: async (node, report) => {
      if (stopped) {
        return;
      }
      const work = finish(node, report);
      inFlight.add(work);
      await work;
      inFlight.delete(work);
    },
    stop: async () => {
      stopped = true;
      // Work that does not end in time is left: it fails against a closed database as a warning.
      await within(Promise.all(inFlight), c.stopBoundMs ?? defaultStopBoundMs);
    },
  };
}
