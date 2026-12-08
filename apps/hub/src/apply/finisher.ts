import type { NodeIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';

import { behindStore } from '../database/behind.js';
import { runStore } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { applyLocked, settleRuns } from './apply.js';
import type { ApplyContext } from './apply.js';
import { describePlanRefusal, nothingLeftToDo, planNode } from './plan.js';
import { takePushLock } from './push-lock.js';

// The report path of the apply (ADR-0031): after the Hub records a report from a Node that is
// behind, it finishes the apply. It holds the Node's push lock from the check that no run is in
// progress until it has cleared, marked, or pushed, and reads when runs ended only from its own run
// records, never from the report. After any run of the Node ends, it pushes nothing until half the
// Node's check-in interval has passed since the Hub recorded that end.

export type FinisherContext = ApplyContext & {
  /** The Hub's own version: it pushes only to an Agent whose last report names it. */
  readonly version: string;
  readonly warn: (message: string) => void;
};

export type Finisher = {
  /**
   * Finishes the apply for `node` after `report` was recorded. Never rejects: what goes wrong is
   * warned. A Node that is not behind, or that has a run in progress or another pusher, is left
   * as it is.
   */
  afterReport: (node: NodeIdentity, report: Report) => Promise<void>;
  /** Waits for the work in flight to end; a report handed in after this does nothing. */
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

  // Whether the latest end of a run of `node` was recorded less than half of `report`'s check-in
  // interval ago, and the run, when it was.
  function inWait(node: NodeIdentity, report: Report) {
    const last = runs.lastEnded(node);
    const waitMs = report.intervalSeconds * 500;
    return last !== undefined && Date.parse(c.now()) - Date.parse(last.endedAt) < waitMs
      ? last
      : undefined;
  }

  // Under the Node's push lock, which the caller holds.
  async function finishLocked(node: NodeIdentity, report: Report): Promise<void> {
    if ((await settleRuns(c, node)) !== undefined || behind.get(node) === undefined) {
      return;
    }
    // Checked before planning: `pushRun` checks the version too, but only after the plan, and a
    // held plan would then be marked `held` at every report from an Agent the Hub cannot push to.
    if (reports.get(node)?.versions.agent !== c.version) {
      return;
    }
    const planned = await planNode(c, node, 'report');
    if (planned.kind === 'refused') {
      const message = `The Hub cannot finish the apply for Node ${node}: ${describePlanRefusal(planned.refusal, node)}`;
      if (warned.get(node) !== message) {
        warned.set(node, message);
        c.warn(message);
      }
      return;
    }
    warned.delete(node);
    const { plan } = planned;
    if (nothingLeftToDo(plan)) {
      behind.clear(node, plan.plannedAt);
      return;
    }
    const ended = inWait(node, report);
    if (ended !== undefined) {
      if (ended.lacking > 0) {
        behind.mark(
          node,
          'incomplete',
          `Run ${ended.run} ended with ${String(ended.lacking)} operation(s) failed or skipped.`,
          ended.run,
          c.now(),
        );
      }
      return;
    }
    await applyLocked(c, plan);
  }

  async function finish(node: NodeIdentity, report: Report): Promise<void> {
    try {
      if (behind.get(node) === undefined) {
        // Read before the lock, so a report from a Node that is not behind never holds it.
        return;
      }
      const lock = takePushLock(c.pushLocks, node);
      if (lock === undefined) {
        return;
      }
      try {
        await finishLocked(node, report);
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
      await Promise.all(inFlight);
    },
  };
}
