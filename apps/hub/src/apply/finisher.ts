import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { Report } from '@handspike/api/report.js';
import { runPayloadSchema } from '@handspike/api/run.js';

import { behindStore } from '../database/behind.js';
import { runStore } from '../database/runs.js';
import { lastReports } from '../database/stores.js';
import { applyPlan } from './apply.js';
import type { ApplyContext } from './apply.js';
import { describePlanRefusal, nothingLeftToDo, planNode } from './plan.js';
import { takePushLock } from './push-lock.js';

// The report path of the apply (ADR-0031): after the Hub records a report from a Node that is
// behind, it finishes the apply, and pushes again only when no run of the Node is in progress. The
// run's own end is never a reason to push: a failed operation is pushed again at a later report.

export type FinisherContext = ApplyContext & {
  /** The Hub's own version: it pushes only to an Agent whose last report names it. */
  readonly version: string;
  readonly warn: (message: string) => void;
};

export type Finisher = {
  /**
   * Finishes the apply for `node` after `report` was recorded. Never throws: what goes wrong is
   * warned. A Node that is not behind, or that has a run in progress or another pusher, is left
   * as it is.
   */
  afterReport: (node: NodeIdentity, report: Report) => Promise<void>;
};

// The runs `report` says ended, in the order it names them.
function endedRuns(report: Report): RunIdentity[] {
  return report.entries.flatMap((entry) => {
    if (entry.kind !== 'run') {
      return [];
    }
    const payload = runPayloadSchema.safeParse(entry.payload);
    return payload.success && payload.data.event === 'ended' ? [payload.data.run] : [];
  });
}

export function applyFinisher(c: FinisherContext): Finisher {
  const behind = behindStore(c.database);
  const runs = runStore(c.database);
  const reports = lastReports(c.database);
  // The reason each Node was last warned of, so a steady refusal warns once, not at every report.
  const warned = new Map<NodeIdentity, string>();

  // Whether the Hub may plan for `node` now: it is behind, idle, and at the Agent's version. Holds
  // the push lock while it settles the runs a dead pusher left, then lets it go for `applyPlan`.
  async function ready(node: NodeIdentity): Promise<boolean> {
    if (behind.get(node) === undefined) {
      return false;
    }
    const lock = takePushLock(c.pushLocks, node);
    if (lock === undefined) {
      return false;
    }
    try {
      runs.holdPendingAsUnanswered(node, c.now());
      await c.pusher.withdrawUnanswered(node);
      return runs.inProgress(node) === undefined && reports.get(node)?.versions.agent === c.version;
    } finally {
      lock.release();
    }
  }

  // An ended run with a failed or skipped operation leaves the Node incomplete.
  function refreshIncomplete(node: NodeIdentity, ended: readonly RunIdentity[]): void {
    for (const run of ended) {
      const record = runs.get(run);
      const lacking = record?.operations.filter(
        ({ status }) => status === 'failed' || status === 'skipped',
      );
      if (lacking !== undefined && lacking.length > 0) {
        behind.mark(
          node,
          'incomplete',
          `Run ${run} ended with ${String(lacking.length)} operation(s) failed or skipped.`,
          run,
          c.now(),
        );
      }
    }
  }

  async function finish(node: NodeIdentity, report: Report): Promise<void> {
    if (!(await ready(node))) {
      return;
    }
    const ended = endedRuns(report);
    refreshIncomplete(node, ended);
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
    // The end of a run plans only to clear: a failed operation waits for a later report.
    if (ended.length > 0 && !nothingLeftToDo(plan)) {
      return;
    }
    await applyPlan(c, plan);
  }

  return {
    afterReport: async (node, report) => {
      try {
        await finish(node, report);
      } catch (error) {
        c.warn(
          `The Hub could not finish the apply for Node ${node}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}
