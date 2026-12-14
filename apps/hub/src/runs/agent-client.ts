import type { Exchange, Unanswered } from '@handspike/api/connection.js';
import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import {
  logChangedSchema,
  runAcceptedSchema,
  runPushStatuses,
  runWithdrawnRefusalSchema,
  runWithdrawnSchema,
  tooManyRunsSchema,
} from '@handspike/api/run.js';
import type { EntryPosition, RunPush, RunWithdraw } from '@handspike/api/run.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import type { AgentStatus } from '@handspike/api/status.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';

// The Hub's side of the run call, the withdrawal and the status call (ADR-0044, ADR-0054), which
// travel over the Node's Agent connection, and `callAgent`, which still carries the update call to
// the Agent's listener over HTTP until that call moves to the connection too.
//
// A call ends in one of three ways, which the Hub records differently. An answer says what the
// Agent did. A call that never reached the Agent, because the Node had no connection open for
// calls or the frame could not be sent, left the Agent doing nothing. A call that may have reached
// the Agent and got no answer leaves the Hub not knowing, so a push that ends so is withdrawn.

/** The `fetch` the client sends through; tests pass their own. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** How a push ended. */
export type PushCallOutcome =
  | { readonly kind: 'accepted'; readonly entry: EntryPosition }
  | { readonly kind: 'refused'; readonly code: 'log_changed' | 'withdrawn' | 'too_many_runs' }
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
  /** The wait for each answer: `agentCallTimeoutMs` unless a test shortens it. */
  readonly timeoutMs?: number;
};

/**
 * Where and as whom the Hub calls one Node's Agent at its listener over HTTP, which only the update
 * call still does.
 */
export type AgentCallTarget = {
  /** The origin of the Agent the Hub recorded for the Node. */
  readonly agentOrigin: string;
  /** The Hub's credential for the Node's Agent. */
  readonly credential: string;
  readonly fetch: Fetch;
  readonly timeoutMs?: number;
  /** The Hub's own version, which the version header names. */
  readonly version: string;
};

// Error codes that say no connection was made: the name did not resolve, nothing listened, no
// route led there, or TLS refused the Agent's certificate before any byte of the request left.
// Every other failure, a timeout included, may have come after the Agent read the request.
const notConnectedCodes = new Set([
  'ConnectionRefused',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'FailedToOpenSocket',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

// The most bytes of an answer the Hub reads over HTTP. Every answer the update call and the status
// call give is a small JSON object; a larger one is no answer, and is not read whole.
const maxAnswerBytes = 64 * 1024;

// The body as text, read up to `limit` bytes, or undefined when it is longer.
async function boundedText(response: Response, limit: number): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return '';
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- a stream is read chunk by chunk.
    const { done, value } = await reader.read();
    if (done) {
      return new TextDecoder().decode(Buffer.concat(chunks));
    }
    size += value.byteLength;
    if (size > limit) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- it leaves the loop.
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

/** A call's method, body, and the body's `Content-Type`. */
export type CallRequest = {
  readonly method: 'GET' | 'POST';
  readonly body?: RequestInit['body'];
  readonly contentType?: string;
};

/**
 * Sends one call to the Agent's listener over HTTP, with the Hub's credential and version header,
 * as the update call still is, and reads its status
 * and JSON body, or says why it got none: a connection never made, or no answer the Hub can read
 * within `timeoutMs`. A redirect is never followed. Never throws, and no reason names the
 * credential.
 */
export async function callAgent(
  target: AgentCallTarget,
  path: string,
  request: CallRequest,
): Promise<Exchange> {
  const { agentOrigin, credential, fetch, timeoutMs = agentCallTimeoutMs, version } = target;
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(new URL(path, agentOrigin).href, {
      ...(request.body === undefined ? {} : { body: request.body }),
      headers: {
        ...(request.contentType === undefined ? {} : { 'Content-Type': request.contentType }),
        [authorizationHeaderName]: authorizationHeader(credential),
        [versionHeader]: formatParty({ program: 'hub', version }),
      },
      method: request.method,
      // A redirect is no answer: following it would send the Hub credential's request to an origin
      // other than the Agent's (ADR-0053).
      redirect: 'manual',
      signal: timeout,
    });
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).replaceAll(
      credential,
      '…',
    );
    if (timeout.aborted) {
      return { kind: 'no-answer', reason: `the Agent did not answer within ${timeoutMs / 1000} s` };
    }
    const code = errorCode(error);
    return code !== undefined && notConnectedCodes.has(code)
      ? { kind: 'not-reached', reason: `no connection could be made to the Agent: ${detail}` }
      : { kind: 'no-answer', reason: `the call to the Agent broke off: ${detail}` };
  }
  try {
    const text = await boundedText(response, maxAnswerBytes);
    if (text === undefined) {
      return {
        kind: 'no-answer',
        reason: `the Agent's answer, HTTP ${response.status}, is larger than ${maxAnswerBytes} bytes`,
        status: response.status,
      };
    }
    return { body: JSON.parse(text) as unknown, kind: 'answer', status: response.status };
  } catch {
    return {
      kind: 'no-answer',
      reason: timeout.aborted
        ? `the Agent did not finish its answer within ${timeoutMs / 1000} s`
        : `the Agent's answer, HTTP ${response.status}, was not JSON`,
      status: response.status,
    };
  }
}

// Sends one call over the Node's Agent connection. The run call and the withdrawal close the
// connection when no answer comes in time, so a frame still queued never reaches the Agent after a
// call the Hub sends later (ADR-0054).
const exchange = async (
  target: ConnectionTarget,
  name: 'run' | 'withdraw' | 'status',
  body: RunPush | RunWithdraw | undefined,
): Promise<Exchange> =>
  target.calls.call(target.node, name, body, {
    closeOnNoAnswer: name !== 'status',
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
 * Pushes `push` to the Node's Agent once, as the run call (ADR-0044, ADR-0054), and reads the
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
 * Withdraws a run from the Node's Agent, as the withdraw call (ADR-0044, ADR-0054), and reads the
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
