import {
  activityPayloadSchema,
  activityReason,
  knownCandidate,
  knownVersions,
} from '@handspike/api/activity.js';
import type { ActivityPayload } from '@handspike/api/activity.js';
import type { LogIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { canonicalJson } from '@handspike/api/json.js';
import { operationPayloadSchema } from '@handspike/api/run.js';
import { redactText } from '@handspike/engine/capture/redact.js';

import type { LocalLog } from '../state/log.js';

type Evidence = { reason: string; from?: readonly string[]; candidate?: string };
type Start = { log: LogIdentity; sequence: number };
type Outcome = {
  event: 'completed' | 'failed' | 'interrupted';
  reason: string;
  to?: readonly string[];
};

function evidence(item: string, change: Evidence) {
  const from = knownVersions(change.from);
  const candidate = knownCandidate(change.candidate);
  return {
    reason: activityReason(change.reason),
    subject: redactText(item),
    ...(from && { from }),
    ...(candidate && { candidate }),
  };
}

/**
 * Independent work only. Use the open log under the state folder lock. Record a start
 * before changing anything, then finish it on that same log after verification and keeping
 * the result. A restart interrupts every unfinished start. Recording grants no permission.
 *
 * Pass the operation id as the subject and a short reason without raw inputs, command output
 * or credentials. Times are UTC instants from the Agent clock. Use agentActivity(loop.log())
 * for each pass. The check-in loop delivers these entries with the next report. A caller
 * outside a check-in can ask for one with loop.reportNow(). Never finish into a replacement
 * log after a move aside. An append failure must stop the work as for a pushed operation.
 */
export function agentActivity(log: LocalLog) {
  function append(payload: ActivityPayload & JsonValue, occurredAt: string) {
    activityPayloadSchema.parse(payload);
    return log.append({
      kind: 'activity',
      occurredAt,
      payload,
    });
  }

  function begin(subject: string, change: Evidence, occurredAt: string): Start {
    const { sequence } = append({ event: 'started', ...evidence(subject, change) }, occurredAt);
    return { log: log.identity.identity, sequence };
  }

  function finish(start: Start, outcome: Outcome, occurredAt: string) {
    const entry = log.entryAt(start.sequence);
    const begun = entry?.kind === 'activity' && activityPayloadSchema.parse(entry.payload);
    if (start.log !== log.identity.identity || !begun || begun.event !== 'started') {
      throw new Error('The independent attempt did not start in this log.');
    }
    const to = knownVersions(outcome.to);
    // The unique outcome index also refuses a second finish after a restart.
    append(
      {
        attempt: start.sequence,
        event: outcome.event,
        reason: activityReason(outcome.reason),
        subject: begun.subject,
        ...(to && { to }),
      },
      occurredAt,
    );
  }

  /** Whether the last attempt at `item`, here or in a pushed run, ended with its outcome unknown. */
  function outcomeUnknown(item: string): boolean {
    const last = log.lastOutcome(redactText(item));
    if (last?.kind === 'operation') {
      const payload = operationPayloadSchema.safeParse(last.payload).data;
      return payload?.status === 'failed' && payload.interrupted === true;
    }
    return activityPayloadSchema.safeParse(last?.payload).data?.event === 'interrupted';
  }

  /** A caller resolving a specific hold cannot clear a different, still active reason. */
  function observeHold(
    item: string,
    hold: Evidence | null,
    occurredAt: string,
    resolvedReason?: string,
  ) {
    const subject = redactText(item);
    const last = log.lastHold(subject);
    const previous = last && activityPayloadSchema.parse(last.payload);
    const held =
      previous && (previous.event === 'held' || previous.event === 'hold-changed')
        ? previous
        : undefined;
    if (!hold) {
      if (held && (resolvedReason === undefined || held.reason === resolvedReason)) {
        append({ event: 'cleared', reason: held.reason, subject }, occurredAt);
      }
      return;
    }
    const next = evidence(item, hold);
    if (!held || canonicalJson(held) !== canonicalJson({ ...next, event: held.event })) {
      append({ event: held ? 'hold-changed' : 'held', ...next }, occurredAt);
    }
  }

  return { begin, finish, observeHold, outcomeUnknown };
}
