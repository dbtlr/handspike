import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { LogIdentity, RunIdentity } from '@handspike/api/identity.js';
import { runsPath, withdrawPath } from '@handspike/api/paths.js';
import {
  logChangedSchema,
  runAcceptedSchema,
  runPushStatuses,
  runWithdrawnRefusalSchema,
  runWithdrawnSchema,
  tooManyRunsSchema,
} from '@handspike/api/run.js';
import type { EntryPosition, RunPush, RunWithdraw } from '@handspike/api/run.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';

// The Hub's side of the Agent's run call and withdrawal (ADR-0044). The Hub credential goes only in
// the `Authorization` header, to the Agent origin the Hub recorded for the Node, and never into a
// reason this module gives. A redirect is never followed.
//
// A call ends in one of three ways, which the Hub records differently. An answer says what the
// Agent did. A call that could make no connection never reached the Agent, so the Agent did
// nothing. A call that may have reached the Agent and got no answer leaves the Hub not knowing,
// so a push that ends so is withdrawn.

/** The `fetch` the client sends through; tests pass their own. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The ways a call can end without an answer. */
export type Unanswered =
  | {
      /** No connection could be made, so the request never reached the Agent. */
      readonly kind: 'not-reached';
      /** Why, in a few words. It names no credential. */
      readonly reason: string;
    }
  | {
      /** The request may have reached the Agent, and no answer came back that the Hub can read. */
      readonly kind: 'no-answer';
      readonly reason: string;
      /** The HTTP status of a response the Hub could not read; absent when no response came. */
      readonly status?: number;
    };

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

/** How long the Hub waits for the Agent's answer before it takes the call as unanswered. */
export const agentCallTimeoutMs = 30_000;

/** Where and as whom the Hub calls one Node's Agent. */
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

/** How a call to the Agent came back: its status and JSON body, or why there is none. */
export type Exchange =
  | { readonly kind: 'answer'; readonly status: number; readonly body: unknown }
  | Unanswered;

// The most bytes of an answer the Hub reads. Every answer the run call, the withdrawal, the update
// call, and the status call give is a small JSON object; a larger one is no answer, and is not read
// whole.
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
 * Sends one call to the Agent, with the Hub's credential and version header, and reads its status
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
      // other than the Agent's (ADR-0042).
      redirect: 'manual',
      signal: timeout,
    });
  } catch (error) {
    const detail =
      path === runsPath
        ? 'push failed'
        : (error instanceof Error ? error.message : String(error)).replaceAll(credential, '…');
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

// Sends one JSON call.
const exchange = async (
  target: AgentCallTarget,
  path: string,
  body: RunPush | RunWithdraw,
): Promise<Exchange> =>
  callAgent(target, path, {
    body: JSON.stringify(body),
    contentType: 'application/json',
    method: 'POST',
  });

const unreadable = (status: number): Unanswered => ({
  kind: 'no-answer',
  reason: `the Agent's answer, HTTP ${status}, is not one the run call gives`,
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
 * Pushes `push` to the Agent once (ADR-0044) and reads the answer by the schemas of
 * `@handspike/api/run.js`: 202 accepted at an entry, or a 409 or 503 refusal. Anything else is no
 * answer, as is an answer for another run or another log. Never throws.
 */
export async function pushToAgent(
  target: AgentCallTarget,
  push: RunPush,
): Promise<PushCallOutcome> {
  const got = await exchange(target, runsPath, push);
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
 * Withdraws a run from the Agent (ADR-0044) and reads the answer: 200 accepted or withdrawn at an
 * entry, or 409 `log_changed`. Anything else is no answer, as is an answer for another run or
 * another log. Never throws.
 */
export async function withdrawFromAgent(
  target: AgentCallTarget,
  withdraw: RunWithdraw,
): Promise<WithdrawCallOutcome> {
  const got = await exchange(target, withdrawPath, withdraw);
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
