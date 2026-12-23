import type { Exchange, Unanswered } from '@handspike/api/connection.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import {
  logChangedSchema,
  networkHeldSchema,
  runAcceptedSchema,
  runPushStatuses,
  runWithdrawnRefusalSchema,
  runWithdrawnSchema,
  tooManyRunsSchema,
} from '@handspike/api/run.js';
import type { EntryPosition, RunPush, RunWithdraw } from '@handspike/api/run.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import type { AgentStatus } from '@handspike/api/status.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

// The Hub sends run, withdrawal and status calls over the Node’s Agent connection.
//
// A call ends in one of three ways, which the Hub records differently. An answer says what the
// Agent did. A call that never reached the Agent, because the Node had no connection open for
// calls or the frame could not be sent, left the Agent doing nothing. A call that may have reached
// the Agent and got no answer leaves the Hub not knowing, so a push that ends so is withdrawn.

/** How a push ended. */
export type PushCallOutcome =
  | { readonly kind: 'accepted'; readonly entry: EntryPosition }
  | {
      readonly kind: 'refused';
      readonly code: 'log_changed' | 'withdrawn' | 'too_many_runs' | 'network_held';
    }
  | Unanswered;

/** How a withdrawal ended. */
export type WithdrawCallOutcome =
  | { readonly kind: 'accepted'; readonly entry: EntryPosition }
  | { readonly kind: 'withdrawn'; readonly entry: EntryPosition }
  | { readonly kind: 'log_changed' }
  | Unanswered;

/** How long the Hub waits for the Agent's answer before it takes a call as unanswered. */
export const agentCallTimeoutMs = 30_000;

/** The Node whose Agent the Hub calls over its Agent connection, and how long it waits. */
export type ConnectionTarget = {
  readonly calls: Pick<AgentCalls, 'call'>;
  readonly node: NodeIdentity;
  /** Set to call only the Agent of this pairing, by the hash of its credential. */
  readonly pairing?: CredentialHash | undefined;
  /** The wait for each answer: `agentCallTimeoutMs` unless a test shortens it. */
  readonly timeoutMs?: number;
};

// Sends one call over the Node's Agent connection. The run call and the withdrawal close the
// connection when no answer comes in time, so a frame still queued never reaches the Agent after a
// call the Hub sends later.
const exchange = async (
  target: ConnectionTarget,
  name: 'run' | 'withdraw' | 'status',
  body: RunPush | RunWithdraw | undefined,
): Promise<Exchange> =>
  target.calls.call(target.node, name, body, {
    closeOnNoAnswer: name !== 'status',
    ...(target.pairing !== undefined && { pairing: target.pairing }),
    timeoutMs: target.timeoutMs ?? agentCallTimeoutMs,
  });

const unreadable = (status: number): Unanswered => ({
  kind: 'no-answer',
  reason: `the Agent's answer, status ${status}, is not one the call gives`,
  status,
});

// An acceptance or withdrawal answer counts only for the run asked about, at a place in the log
// the call named: the Agent accepts and withdraws only under its current log, which it checked.
const answersFor = (
  answer: { readonly run: string; readonly entry: EntryPosition },
  run: RunIdentity,
  log: LogIdentity,
): boolean => answer.run === run && answer.entry.log === log;

/**
 * Pushes `push` to the Node's Agent once, as the run call, and reads the
 * answer by the schemas of `@handspike/api/run.js`: 202 accepted at an entry, or a 409 or 503
 * refusal. Anything else is no answer, as is an answer for another run or another log, and so is
 * 503 `agent_ending`. Never throws.
 */
export async function pushToAgent(
  target: ConnectionTarget,
  push: RunPush,
): Promise<PushCallOutcome> {
  const got = await exchange(target, 'run', push);
  if (got.kind !== 'answer') {
    return got;
  }
  const { body, status } = got;
  if (status === runPushStatuses.accepted) {
    const accepted = runAcceptedSchema.safeParse(body);
    return accepted.success && answersFor(accepted.data, push.run, push.log)
      ? { entry: accepted.data.entry, kind: 'accepted' }
      : unreadable(status);
  }
  if (status === 409) {
    if (networkHeldSchema.safeParse(body).success) {
      return { code: 'network_held', kind: 'refused' };
    }
    if (logChangedSchema.safeParse(body).success) {
      return { code: 'log_changed', kind: 'refused' };
    }
    if (runWithdrawnRefusalSchema.safeParse(body).success) {
      return { code: 'withdrawn', kind: 'refused' };
    }
  }
  if (status === 503 && tooManyRunsSchema.safeParse(body).success) {
    return { code: 'too_many_runs', kind: 'refused' };
  }
  return unreadable(status);
}

/**
 * Withdraws a run from the Node's Agent, as the withdraw call, and reads the
 * answer: 200 accepted or withdrawn at an entry, or 409 `log_changed`. Anything else is no answer,
 * as is an answer for another run or another log, and so is 503 `agent_ending`. Never throws.
 */
export async function withdrawFromAgent(
  target: ConnectionTarget,
  withdraw: RunWithdraw,
): Promise<WithdrawCallOutcome> {
  const got = await exchange(target, 'withdraw', withdraw);
  if (got.kind !== 'answer') {
    return got;
  }
  const { body, status } = got;
  if (status === 200) {
    const accepted = runAcceptedSchema.safeParse(body);
    if (accepted.success) {
      return answersFor(accepted.data, withdraw.run, withdraw.log)
        ? { entry: accepted.data.entry, kind: 'accepted' }
        : unreadable(status);
    }
    const withdrawn = runWithdrawnSchema.safeParse(body);
    if (withdrawn.success) {
      return answersFor(withdrawn.data, withdraw.run, withdraw.log)
        ? { entry: withdrawn.data.entry, kind: 'withdrawn' }
        : unreadable(status);
    }
  }
  if (status === 409 && logChangedSchema.safeParse(body).success) {
    return { kind: 'log_changed' };
  }
  return unreadable(status);
}

/**
 * The Agent's status, as the status call over the Node's Agent connection answers it with 200, or
 * `undefined` for any other answer or none. Never throws.
 */
export async function statusOfAgent(target: ConnectionTarget): Promise<AgentStatus | undefined> {
  const got = await exchange(target, 'status', undefined);
  return got.kind === 'answer' && got.status === 200
    ? agentStatusSchema.safeParse(got.body).data
    : undefined;
}
