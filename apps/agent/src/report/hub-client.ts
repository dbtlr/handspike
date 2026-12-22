import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import { reportPath } from '@handspike/api/paths.js';
import {
  reportAnswerStatuses,
  reportConflictSchema,
  reportRecordedSchema,
} from '@handspike/api/report.js';
import type { CaptureScope, HeldEntry, Report } from '@handspike/api/report.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';

// The Agent's side of `POST /api/v1/report`: it sends one report and reads the answer.
// The credential goes only in the `Authorization` header, to the Hub origin of the pairing, and
// never into a reason this module gives. A redirect is never followed.

/**
 * The `fetch` the client sends through: `serve` passes the one of `verifiedHub`, which accepts only
 * the Hub its pairing's trust anchor verifies; tests pass their own.
 */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** What one report got back. Anything but a recorded answer or a conflict is no answer. */
export type ReportOutcome =
  | {
      readonly kind: 'recorded';
      /** The last entry the Hub holds from the report's log, absent when it holds none. */
      readonly last?: HeldEntry;
      /** The Node's capture scope the Hub named, absent when it named none. */
      readonly captureScope?: CaptureScope;
      /**
       * The Node's check-in interval the Hub named: seconds, or `null` when the Node's file sets
       * none. Absent when the Hub named nothing about it.
       */
      readonly checkInInterval?: number | null;
      /** The runs the Agent must start no further operation of, absent when there is none. */
      readonly endRuns?: readonly RunIdentity[];
    }
  | { readonly kind: 'conflict' }
  | {
      readonly kind: 'no-answer';
      /** Why, in a few words, for the warning the Agent logs. It names no credential. */
      readonly reason: string;
    };

/** How long the Agent waits for an answer before it takes the report as unanswered. */
export const reportTimeoutMs = 30_000;

/**
 * Sends `report` to the Hub at `hubOrigin` with the Agent's credential and its version header, and
 * reads the answer by the schemas of `@handspike/api/report.js`: a 200 recorded answer or a 409
 * conflict, either naming the report's log. A network error, no answer within `timeoutMs`, another
 * status, or a body that does not parse is no answer. Never throws, except when `signal` aborts.
 */
export async function sendReport({
  credential,
  fetch,
  hubOrigin,
  report,
  signal,
  timeoutMs = reportTimeoutMs,
  version,
}: {
  readonly credential: string;
  readonly fetch: Fetch;
  readonly hubOrigin: string;
  readonly report: Report;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  /** The running Agent's version, which the version header names. */
  readonly version: string;
}): Promise<ReportOutcome> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  let body: unknown;
  try {
    response = await fetch(new URL(reportPath, hubOrigin).href, {
      body: JSON.stringify(report),
      headers: {
        'Content-Type': 'application/json',
        [authorizationHeaderName]: authorizationHeader(credential),
        [versionHeader]: formatParty({ program: 'agent', version }),
      },
      method: 'POST',
      // A redirect is no answer: following it would send the report, the Node's captured state,
      // to an origin other than the Hub of the pairing.
      redirect: 'manual',
      signal: AbortSignal.any([signal, timeout]),
    });
    body = await response.json().catch(() => undefined);
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) {
      return noAnswer(`the Hub did not answer in time, within ${timeoutMs / 1000} s`);
    }
    const detail = error instanceof Error ? error.message : String(error);
    return noAnswer(`the Agent could not reach the Hub: ${detail.replaceAll(credential, '…')}`);
  }
  return readAnswer(response.status, body, report.log.identity);
}

const noAnswer = (reason: string): ReportOutcome => ({ kind: 'no-answer', reason });

// Reads an answer's status and body. An answer that names another log than the report's is no
// answer, since nothing in it says where the Hub stands on this one.
function readAnswer(status: number, body: unknown, log: string): ReportOutcome {
  if (status !== reportAnswerStatuses.recorded && status !== reportAnswerStatuses.conflict) {
    return noAnswer(`the Hub answered HTTP ${status}`);
  }
  const parsed =
    status === reportAnswerStatuses.recorded
      ? reportRecordedSchema.safeParse(body)
      : reportConflictSchema.safeParse(body);
  if (!parsed.success) {
    return noAnswer(`the Hub's answer, HTTP ${status}, did not parse`);
  }
  if (parsed.data.log !== log) {
    return noAnswer(`the Hub answered HTTP ${status} for another log`);
  }
  if (!('outcome' in parsed.data)) {
    return { kind: 'conflict' };
  }
  const { captureScope, checkInInterval, endRuns, last } = parsed.data;
  return {
    kind: 'recorded',
    ...(last === undefined ? {} : { last }),
    ...(captureScope === undefined ? {} : { captureScope }),
    ...(checkInInterval === undefined ? {} : { checkInInterval }),
    ...(endRuns === undefined ? {} : { endRuns }),
  };
}
