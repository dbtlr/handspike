import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { splitHolds } from '@handspike/api/requests.js';

import { recordApplyHolds } from '../database/activity.js';
import { behindStore } from '../database/behind.js';
import type { BehindReason } from '../database/behind.js';
import { networkChecksFor, networkDetail, networkHold } from '../database/network-hold.js';
import { pairingOf } from '../database/pairing.js';
import { releaseStore } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import type { Recovery } from '../network/recovery.js';
import { localIdentity } from '../network/ssh.js';
import type { PushRefusal, RunPusher } from '../runs/push.js';
import { recordRaising } from '../store/state.js';
import { notAtVersionDetail } from '../update/describe.js';
import { inventoryCheck, nothingOwed, onlyStartsChecks, workOf } from './plan.js';
import type { HeldOperation, NodePlan, PlanContext } from './plan.js';
import { takePushLock } from './push-lock.js';
import { hasFullPasswordlessSudo } from './standing-sudo.js';

// Pushing a plan to a Node: one pusher at a time, the Node recorded as behind before
// any run of the apply is recorded, and a run pushed only when no run of the Node is in progress.
// A run that only starts drift checks is no work the Node is behind for.
// Every write to the Node's behind record happens under its push lock, after that check.

export type ApplyContext = PlanContext & {
  readonly recovery?: Recovery | undefined;
  readonly identity?: string | undefined;
  readonly approveNetwork?: boolean | undefined;
  readonly pusher: RunPusher;
  /** The folder of the Nodes' push locks. */
  readonly pushLocks: string;
  /** The push's `admit` check: when it answers false, the apply pushes and records nothing. */
  readonly admit?: () => boolean;
};

/** Why the apply pushed nothing, or why what it pushed did not get to run. */
export type ApplyRefusal =
  | PushRefusal
  /** Another pusher holds the Node's push lock. */
  | { readonly kind: 'push-under-way' }
  /** A run of the Node has not ended: the Agent's, or one the Hub carries out itself. */
  | RunInProgress
  /** The Node's state or its pairing changed since the plan, so the plan no longer describes it. */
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
  | { readonly kind: 'not-pushed'; readonly refusal: ApplyRefusal; readonly behind: boolean }
  /** The context's `admit` check said no just before the push, which recorded nothing. */
  | { readonly kind: 'not-admitted' };

/**
 * Settles the runs of `node` under its push lock, which the caller holds, and gives the run that
 * keeps the Hub from pushing, or `undefined` when there is none. Every pusher holds the lock while
 * its run is pending, so a pending run found now was left by a pusher that died: it is held as
 * unanswered, and every unanswered run is withdrawn. A run whose withdrawal got no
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
 * Node's runs and refuses while one has not ended, or first for a network hold that the plan does not
 * recover, then applies the plan as `applyLocked` does. When another pusher holds the lock, it
 * writes nothing: that pusher marks the Node itself. Never throws for a refusal; the result says why
 * nothing was pushed.
 */
export async function applyPlan(
  c: ApplyContext,
  plan: NodePlan,
  sudoPassword?: string,
): Promise<ApplyResult> {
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
    const blocked = (detail: string): ApplyResult => ({
      behind: behindStore(c.database).get(node) !== undefined,
      kind: 'not-pushed',
      refusal: { detail, kind: 'malformed' },
    });
    if (
      plan.run.some(({ operation }) => operation.network === 'access') &&
      (!c.identity || !c.recovery || !(await localIdentity('/', c.identity)))
    ) {
      return blocked(
        `Use handspike-hub node apply ${node} --identity-file FILE for the fresh administrator SSH login.`,
      );
    }
    // Before the hold, which can stand beside a run whose push got no answer: the checks that clear the
    // hold wait for that run.
    const unsettled = await settleRuns(c, node);
    const hold = networkHold(c.database, node);
    if (hold && (!plan.recovery?.proof || !c.recovery || !c.approveNetwork)) {
      return blocked(networkDetail(hold));
    }
    if (unsettled !== undefined) {
      return notPushed(c, plan, unsettled, unsettled.kind, unsettled.run);
    }
    if (plan.recovery) {
      if (
        !hold ||
        stateMoved(c, plan) ||
        c.admit?.() === false ||
        (plan.sudo === true) !== (sudoPassword !== undefined) ||
        !(await c.recovery?.release(plan))
      ) {
        return blocked(
          'The recovery proof or state changed. Run node verify-network again and review the new plan.',
        );
      }
    }
    const result = await applyLocked(c, plan, sudoPassword);
    if (result.kind === 'nothing-to-do' || result.kind === 'all-held') {
      // No run shows that the operator applied, which ends what an unknown outcome holds.
      whilePaired(c, plan, () => {
        runStore(c.database).settleUnknown(node, c.now());
      });
    }
    return result;
  } finally {
    lock.release();
  }
}

const heldDetail = ({ held }: NodePlan): string =>
  `${String(splitHolds(held).owed.length)} operation(s) are held back and not sent.`;

// Records that the Node of `plan` is behind for `reason`, and answers that nothing was pushed. A plan
// that only starts drift checks owes the Node nothing, so it leaves the Node's record as it is.
function notPushed(
  c: ApplyContext,
  plan: NodePlan,
  refusal: ApplyRefusal,
  reason: BehindReason,
  run: RunIdentity | undefined,
): ApplyResult {
  const behind = behindStore(c.database);
  if (!onlyStartsChecks(plan)) {
    const work = workOf(plan);
    whilePaired(c, plan, () => {
      behind.mark(plan.node, reason, behindDetail(refusal), run, c.now(), false, work);
    });
  }
  return { behind: behind.get(plan.node) !== undefined, kind: 'not-pushed', refusal };
}

const pairingChanged = (c: Pick<ApplyContext, 'database'>, { node, pairing }: NodePlan): boolean =>
  pairingOf(c.database, node) !== pairing;

// Records what `plan` leaves the Node owed, in one transaction, and nothing once the pairing it was made
// under has ended: the next pairing owes nothing of it.
function whilePaired(c: Pick<ApplyContext, 'database'>, plan: NodePlan, record: () => void): void {
  recordRaising(c.database, () => {
    if (!pairingChanged(c, plan)) {
      record();
    }
  });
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
      return notAtVersionDetail(refusal.agentVersion, refusal.update);
    }
    case 'agent-refused': {
      return `Run ${refusal.run} was not accepted: ${refusal.refusal}.`;
    }
    case 'no-answer': {
      return `The push of run ${refusal.run} got no answer.`;
    }
    default: {
      return 'The Hub did not push the plan.';
    }
  }
}

/** Whether the Node has reported since the state `basis` names. */
export function basisMoved(
  database: ApplyContext['database'],
  node: NodeIdentity,
  basis: NodePlan['basis'],
): boolean {
  const state = nodeStateStore(database).get(node);
  return state?.log !== basis.log || (state.sequence ?? 0) !== basis.sequence;
}

/** Whether the Node's stored state, or its pairing, is no longer the one `plan` was made from. */
export function stateMoved(c: Pick<ApplyContext, 'database'>, plan: NodePlan): boolean {
  if (pairingChanged(c, plan) || basisMoved(c.database, plan.node, plan.basis)) {
    return true;
  }
  if (
    plan.run.some(
      ({ operation }) =>
        operation.network && networkChecksFor(c.database, plan.node) !== operation.network,
    )
  ) {
    return true;
  }
  if (plan.fullPasswordlessSudo && !hasFullPasswordlessSudo(c.database, plan.node)) {
    return true;
  }
  const inventoryHold = inventoryCheck(c.database, plan.node);
  return plan.run.some((entry) => inventoryHold(entry) !== undefined);
}

/** A decision that marks the Node behind also records the holds the plan found. */
export function markPlan(c: ApplyContext, plan: NodePlan, mark: () => void) {
  whilePaired(c, plan, () => {
    recordApplyHolds(c.database, plan, c.now());
    mark();
  });
}

/**
 * Clears the Node of a plan that an apply owes nothing more. A hold for a stage neither marks a Node
 * nor clears one, so the Node stays behind while it does not match what a stage it missed released,
 * and while a stage has come to hold work that an earlier apply still owed.
 */
export function settleOwed(c: ApplyContext, plan: NodePlan): 'cleared' | 'kept' {
  const { node, plannedAt } = plan;
  const behind = behindStore(c.database);
  return recordRaising(c.database, () => {
    if (pairingChanged(c, plan)) {
      return 'kept';
    }
    const owes = (plan.missed?.owed.length ?? 0) > 0 || behind.owes(node, workOf(plan).staged);
    const result = owes ? 'kept' : behind.clear(node, plannedAt);
    if (result === 'cleared' || plan.held.length > 0) {
      recordApplyHolds(c.database, plan, c.now());
    }
    return result;
  });
}

/**
 * Applies `plan` under the Node's push lock, which the caller holds after `settleRuns` found no run
 * in progress. A plan of a state the Node has left changes nothing. Otherwise a plan that owes the
 * Node nothing clears it, as `settleOwed` says, and one that only holds operations marks it `held`. Otherwise it
 * reads the Node's runs once more, which a run the Hub carries out itself may have joined since
 * `settleRuns`, and pushes the run. The Node is marked `applying` just before the run is recorded,
 * and `unreached` when the Agent refuses the push or gives no answer. A run that only starts drift
 * checks owes the Node nothing: just before it is recorded, the Node is cleared as `settleOwed` says,
 * and no outcome of the push marks it, so no catch-up writes over an edit made since.
 */
export async function applyLocked(
  c: ApplyContext,
  plan: NodePlan,
  sudoPassword?: string,
): Promise<ApplyResult> {
  const { node } = plan;
  const behind = behindStore(c.database);
  const hold = networkHold(c.database, node);
  if (hold) {
    return {
      behind: true,
      kind: 'not-pushed',
      refusal: { detail: networkDetail(hold), kind: 'malformed' },
    };
  }
  if ((plan.sudo === true) !== (sudoPassword !== undefined) || stateMoved(c, plan)) {
    return {
      behind: behind.get(node) !== undefined,
      kind: 'not-pushed',
      refusal: { kind: 'state-moved' },
    };
  }
  releaseStore(c.database).caughtUp(node, plan.missed?.matched ?? [], plan.plannedAt);
  if (nothingOwed(plan)) {
    const cleared = settleOwed(c, plan);
    return plan.held.length > 0
      ? { held: plan.held, kind: 'all-held' }
      : { behind: cleared, kind: 'nothing-to-do' };
  }
  const needsSudo = plan.held.some((entry) => entry.needsSudo);
  if (plan.run.length === 0) {
    markPlan(c, plan, () => {
      behind.mark(
        node,
        'held',
        needsSudo ? 'The Node needs sudo.' : heldDetail(plan),
        // Keep the run whose one-run checks still cover this pending apply.
        needsSudo ? behind.get(node)?.run : undefined,
        c.now(),
        needsSudo,
        workOf(plan),
      );
    });
    return { held: plan.held, kind: 'all-held' };
  }
  const carried = runStore(c.database).inProgress(node);
  if (carried !== undefined) {
    const refusal: ApplyRefusal = { kind: 'run-in-progress', ...carried };
    return notPushed(c, plan, refusal, refusal.kind, refusal.run);
  }
  const result = await c.pusher.pushRun(
    node,
    plan.run.map(({ operation }) => operation),
    {
      ...(sudoPassword === undefined ? {} : { sudoPassword }),
      admit: () => c.admit?.() !== false && !stateMoved(c, plan),
      authorized: plan.fullPasswordlessSudo === true,
      changes: plan.run.flatMap(({ operation, changes = [] }) =>
        changes.map((change) => ({ ...change, operation: operation.id })),
      ),
      onRecording: (run) => {
        if (c.identity && plan.run.some((entry) => entry.operation.network === 'access')) {
          c.recovery?.remember(run, c.identity);
        }
        if (onlyStartsChecks(plan)) {
          settleOwed(c, plan);
          return;
        }
        markPlan(c, plan, () => {
          behind.mark(
            node,
            'applying',
            needsSudo
              ? `The Node needs sudo. Pushing independent work in ${run}.`
              : `Run ${run} is being pushed.`,
            run,
            c.now(),
            needsSudo,
            workOf(plan),
          );
        });
      },
    },
  );
  if (result.kind === 'not-admitted') {
    if (stateMoved(c, plan)) {
      return {
        behind: behind.get(node) !== undefined,
        kind: 'not-pushed',
        refusal: { kind: 'state-moved' },
      };
    }
    return result;
  }
  if (result.kind === 'not-pushed') {
    return refusedPush(c, plan, result.reason);
  }
  const { outcome, run } = result;
  if (outcome === 'refused' || outcome === 'withdrawn') {
    c.recovery?.forget(run);
  }
  if (outcome === 'refused') {
    const refusal = runStore(c.database).get(run)?.refusal ?? 'refused';
    return notPushed(c, plan, { kind: 'agent-refused', refusal, run }, 'unreached', run);
  }
  if (outcome === 'unanswered' || outcome === 'withdrawn' || outcome === 'pending') {
    return notPushed(
      c,
      plan,
      { kind: 'no-answer', outcome: outcome === 'withdrawn' ? 'withdrawn' : 'unanswered', run },
      'unreached',
      run,
    );
  }
  return { held: plan.held, kind: 'pushed', run };
}

// The push refused before it recorded anything: those the Hub can finish later mark the Node behind.
function refusedPush(c: ApplyContext, plan: NodePlan, reason: PushRefusal): ApplyResult {
  switch (reason.kind) {
    case 'unanswered-run': {
      return notPushed(c, plan, reason, 'unanswered-run', reason.run);
    }
    case 'not-at-hub-version': {
      return notPushed(c, plan, reason, 'not-at-hub-version', undefined);
    }
    default: {
      return {
        behind: behindStore(c.database).get(plan.node) !== undefined,
        kind: 'not-pushed',
        refusal: reason,
      };
    }
  }
}
