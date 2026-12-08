import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';

import { behindStore } from '../database/behind.js';
import type { BehindReason } from '../database/behind.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import type { PushRefusal, RunPusher } from '../runs/push.js';
import { nothingLeftToDo } from './plan.js';
import type { HeldOperation, NodePlan, PlanContext } from './plan.js';
import { takePushLock } from './push-lock.js';

// Pushing a plan to a Node (ADR-0031): one pusher at a time, the Node recorded as behind before
// any run of the apply is recorded, and a run pushed only when no run of the Node is in progress.
// Every write to the Node's behind record happens under its push lock, after that check.

export type ApplyContext = PlanContext & {
  readonly pusher: RunPusher;
  /** The folder of the Nodes' push locks. */
  readonly pushLocks: string;
};

/** Why the apply pushed nothing, or why what it pushed did not get to run. */
export type ApplyRefusal =
  | PushRefusal
  /** Another pusher holds the Node's push lock. */
  | { readonly kind: 'push-under-way' }
  /** A run of the Node has not ended: the Agent's, or one the Hub carries out itself. */
  | RunInProgress
  /** The Node's state changed since the plan, so the plan no longer describes it. */
  | { readonly kind: 'state-moved' }
  | { readonly kind: 'agent-refused'; readonly run: RunIdentity; readonly refusal: string }
  | {
      readonly kind: 'no-answer';
      readonly run: RunIdentity;
      readonly outcome: 'unanswered' | 'withdrawn';
    };

type RunInProgress = {
  readonly kind: 'run-in-progress';
  readonly run: RunIdentity;
  readonly carriedBy: 'agent' | 'hub';
};

export type ApplyResult =
  | { readonly kind: 'nothing-to-do'; readonly behind: 'cleared' | 'kept' }
  | { readonly kind: 'all-held'; readonly held: readonly HeldOperation[] }
  | { readonly kind: 'pushed'; readonly run: RunIdentity; readonly held: readonly HeldOperation[] }
  /** `behind` says whether the Node is marked behind after the apply. */
  | { readonly kind: 'not-pushed'; readonly refusal: ApplyRefusal; readonly behind: boolean };

/**
 * Settles the runs of `node` under its push lock, which the caller holds, and gives the run that
 * keeps the Hub from pushing, or `undefined` when there is none. Every pusher holds the lock while
 * its run is pending, so a pending run found now was left by a pusher that died: it is held as
 * unanswered, and every unanswered run is withdrawn (ADR-0044). A run whose withdrawal got no
 * answer is still a run in progress.
 */
export async function settleRuns(
  c: Pick<ApplyContext, 'database' | 'now' | 'pusher'>,
  node: NodeIdentity,
): Promise<Extract<ApplyRefusal, { kind: 'unanswered-run' }> | RunInProgress | undefined> {
  const runs = runStore(c.database);
  runs.holdPendingAsUnanswered(node, c.now());
  await c.pusher.withdrawUnanswered(node);
  const [waiting] = runs.awaiting(node);
  if (waiting !== undefined) {
    return { kind: 'unanswered-run', run: waiting.run };
  }
  const carried = runs.inProgress(node);
  return carried === undefined ? undefined : { kind: 'run-in-progress', ...carried };
}

/**
 * Applies `plan`, the operator's way: it takes the Node's push lock and, holding it, settles the
 * Node's runs and refuses while one has not ended, then applies the plan as `applyLocked` does.
 * When another pusher holds the lock, it writes nothing: that pusher marks the Node itself. Never
 * throws for a refusal; the result says why nothing was pushed.
 */
export async function applyPlan(c: ApplyContext, plan: NodePlan): Promise<ApplyResult> {
  const { node } = plan;
  const lock = takePushLock(c.pushLocks, node);
  if (lock === undefined) {
    return {
      behind: behindStore(c.database).get(node) !== undefined,
      kind: 'not-pushed',
      refusal: { kind: 'push-under-way' },
    };
  }
  try {
    const unsettled = await settleRuns(c, node);
    if (unsettled !== undefined) {
      return notPushed(c, node, unsettled, unsettled.kind, unsettled.run);
    }
    return await applyLocked(c, plan);
  } finally {
    lock.release();
  }
}

const heldDetail = (held: readonly HeldOperation[]): string =>
  `${String(held.length)} operation(s) are held back and not sent.`;

// Records that `node` is behind for `reason`, and answers that nothing was pushed.
function notPushed(
  c: ApplyContext,
  node: NodeIdentity,
  refusal: ApplyRefusal,
  reason: BehindReason,
  run: RunIdentity | undefined,
): ApplyResult {
  behindStore(c.database).mark(node, reason, behindDetail(refusal), run, c.now());
  return { behind: true, kind: 'not-pushed', refusal };
}

function behindDetail(refusal: ApplyRefusal): string {
  switch (refusal.kind) {
    case 'run-in-progress': {
      return `Run ${refusal.run} has not ended.`;
    }
    case 'unanswered-run': {
      return `The push of run ${refusal.run} got no answer, and the Hub could not withdraw it.`;
    }
    case 'not-at-hub-version': {
      return `The Agent reports version ${refusal.agentVersion ?? 'none'}, not the Hub's.`;
    }
    case 'agent-refused': {
      return `The Agent refused run ${refusal.run} with ${refusal.refusal}.`;
    }
    case 'no-answer': {
      return `The push of run ${refusal.run} got no answer.`;
    }
    default: {
      return 'The Hub did not push the plan.';
    }
  }
}

/** Whether the Node's stored state is no longer the one `plan` was made from. */
export function stateMoved(c: Pick<ApplyContext, 'database'>, plan: NodePlan): boolean {
  const state = nodeStateStore(c.database).get(plan.node);
  return state?.log !== plan.basis.log || (state.sequence ?? 0) !== plan.basis.sequence;
}

/**
 * Applies `plan` under the Node's push lock, which the caller holds after `settleRuns` found no run
 * in progress. A plan of a state the Node has left changes nothing. Otherwise a plan with nothing
 * left to do clears the Node, and one that only holds operations marks it `held`. Otherwise it
 * reads the Node's runs once more, which a run the Hub carries out itself may have joined since
 * `settleRuns`, and pushes the run. The Node is marked `applying` just before the run is recorded,
 * and `unreached` when the Agent refuses the push or gives no answer.
 */
export async function applyLocked(c: ApplyContext, plan: NodePlan): Promise<ApplyResult> {
  const { node } = plan;
  const behind = behindStore(c.database);
  if (stateMoved(c, plan)) {
    return {
      behind: behind.get(node) !== undefined,
      kind: 'not-pushed',
      refusal: { kind: 'state-moved' },
    };
  }
  if (nothingLeftToDo(plan)) {
    return { behind: behind.clear(node, plan.plannedAt), kind: 'nothing-to-do' };
  }
  if (plan.run.length === 0) {
    behind.mark(node, 'held', heldDetail(plan.held), undefined, c.now());
    return { held: plan.held, kind: 'all-held' };
  }
  const carried = runStore(c.database).inProgress(node);
  if (carried !== undefined) {
    const refusal: ApplyRefusal = { kind: 'run-in-progress', ...carried };
    return notPushed(c, node, refusal, refusal.kind, refusal.run);
  }
  const result = await c.pusher.pushRun(
    node,
    plan.run.map(({ operation }) => operation),
    {
      onRecording: (run) => {
        behind.mark(node, 'applying', `Run ${run} is being pushed.`, run, c.now());
      },
    },
  );
  if (result.kind === 'not-pushed') {
    return refusedPush(c, node, result.reason);
  }
  const { outcome, run } = result;
  if (outcome === 'refused') {
    const refusal = runStore(c.database).get(run)?.refusal ?? 'refused';
    return notPushed(c, node, { kind: 'agent-refused', refusal, run }, 'unreached', run);
  }
  if (outcome === 'unanswered' || outcome === 'withdrawn' || outcome === 'pending') {
    return notPushed(
      c,
      node,
      { kind: 'no-answer', outcome: outcome === 'withdrawn' ? 'withdrawn' : 'unanswered', run },
      'unreached',
      run,
    );
  }
  return { held: plan.held, kind: 'pushed', run };
}

// The push refused before it recorded anything: those the Hub can finish later mark the Node behind.
function refusedPush(c: ApplyContext, node: NodeIdentity, reason: PushRefusal): ApplyResult {
  switch (reason.kind) {
    case 'unanswered-run': {
      return notPushed(c, node, reason, 'unanswered-run', reason.run);
    }
    case 'not-at-hub-version': {
      return notPushed(c, node, reason, 'not-at-hub-version', undefined);
    }
    default: {
      return {
        behind: behindStore(c.database).get(node) !== undefined,
        kind: 'not-pushed',
        refusal: reason,
      };
    }
  }
}

/**
 * The sentence that says why the apply pushed nothing to `node`. `hubVersion`, the Hub's own
 * version, lets it name both versions when the Agent is not at the Hub's.
 */
export function describeApplyRefusal(
  refusal: ApplyRefusal,
  node: NodeIdentity,
  hubVersion?: string,
): string {
  switch (refusal.kind) {
    case 'not-paired': {
      return `${node} is not paired with the Hub, or its pairing was revoked, so the Hub cannot reach its Agent.`;
    }
    case 'no-agent-address': {
      return `The Hub has no address for the Agent of ${node}, so it pushes it no run.`;
    }
    case 'not-at-hub-version': {
      const agent = refusal.agentVersion ?? 'no version';
      const hub = hubVersion === undefined ? 'the Hub’s' : `the Hub’s ${hubVersion}`;
      return `The Agent of ${node} reports ${agent}, not ${hub}; the Hub pushes it no run until it has brought it to its version. ${node} is behind.`;
    }
    case 'unanswered-run': {
      return `A run for ${node} is already pending or working (${refusal.run}): its push got no answer. ${node} is behind, and the change follows once the run is settled.`;
    }
    case 'malformed': {
      return `The Hub cannot push this plan to ${node}: ${refusal.detail}`;
    }
    case 'push-under-way': {
      return `Another push to ${node} is under way, so the Hub pushed nothing; apply again once it has ended.`;
    }
    case 'run-in-progress': {
      return refusal.carriedBy === 'hub'
        ? `A run the Hub carries out itself for ${node} has not ended (${refusal.run}); node adopt ends it. ${node} is behind.`
        : `A run for ${node} is already pending or working (${refusal.run}). ${node} is behind, and the change follows once it has ended.`;
    }
    case 'state-moved': {
      return `The state of ${node} changed since the plan was made; apply again to plan from its new state.`;
    }
    case 'agent-refused': {
      return `The Agent of ${node} refused run ${refusal.run} with ${refusal.refusal}; none of it ran. ${node} is behind.`;
    }
    case 'no-answer': {
      return refusal.outcome === 'withdrawn'
        ? `The push of run ${refusal.run} to ${node} got no answer and was withdrawn; none of it ran. ${node} is behind.`
        : `The push of run ${refusal.run} to ${node} got no answer, so the Hub cannot tell whether it arrived; it withdraws the run before it pushes again. ${node} is behind.`;
    }
    default: {
      return refusal satisfies never;
    }
  }
}
