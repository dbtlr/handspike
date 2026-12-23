import type { Database } from 'bun:sqlite';

import {
  activityPayloadSchema,
  activityReason,
  activityVersions,
  candidateVersion,
  capturedVersions,
} from '@handspike/api/activity.js';
import type { ActivityPayload } from '@handspike/api/activity.js';
import { describeHoldReason } from '@handspike/api/describe.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { NetworkBarrier } from '@handspike/api/network.js';
import type { ReportEntry } from '@handspike/api/report.js';
import type { PlanView } from '@handspike/api/requests.js';
import type { OperationPayload } from '@handspike/api/run-entry.js';
import { redactText } from '@handspike/engine/capture/redact.js';
import { occurrenceSchema } from '@handspike/engine/jobs/schema.js';
import type { Occurrence } from '@handspike/engine/jobs/schema.js';
import { z } from 'zod';

import { nodeStateStore } from './stores.js';

// A change a pushed run carries out, as its plan named it.
const changeSchema = z.object({
  action: z.string(),
  detail: z.string(),
  item: z.string(),
  provider: z.string(),
});
export type PlannedChange = z.infer<typeof changeSchema>;

const evidenceSchema = z.object({
  attempt: z.int().positive().optional(),
  candidate: candidateVersion.optional(),
  change: changeSchema.optional(),
  from: activityVersions.optional(),
  log: z.string().optional(),
  occurrence: occurrenceSchema.optional(),
  operation: z.string().optional(),
  reason: z.string(),
  run: z.string().optional(),
  sequence: z.int().positive().optional(),
  to: activityVersions.optional(),
});

type Activity = z.infer<typeof evidenceSchema> & {
  node: NodeIdentity;
  source: 'agent' | 'operator' | 'job';
  subject: string;
  event:
    | ActivityPayload['event']
    | Occurrence['event']
    | 'working'
    | 'skipped'
    | 'planned'
    | 'replaced'
    | 'revoked';
  occurredAt: string;
  recordedAt: string;
};

export type ActivityRecord = Activity & { position: number };

function append(database: Database, activity: Activity) {
  const { node, source, subject, event, occurredAt, recordedAt, ...evidence } = activity;
  database
    .query(`INSERT INTO activity (node, source, subject, event, occurred_at, recorded_at, evidence, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM activity))`)
    .run(node, source, subject, event, occurredAt, recordedAt, canonicalJson(evidence));
}

/** Called only for a new state-shift entry, in the transaction that holds it. */
export function recordIndependentActivity(
  database: Database,
  node: NodeIdentity,
  log: string,
  entry: ReportEntry,
  recordedAt: string,
) {
  const payload = activityPayloadSchema.parse(entry.payload);
  if ('attempt' in payload) {
    // History still holds a stray outcome, but it cannot settle another attempt.
    const last = database
      .query<{ event: string; subject: string }, [string, string, number]>(
        `SELECT event, subject FROM activity WHERE source = 'agent' AND node = ?
       AND json_extract(evidence, '$.log') = ? AND json_extract(evidence, '$.attempt') = ?
       ORDER BY position DESC LIMIT 1`,
      )
      .get(node, log, payload.attempt);
    if (last?.event !== 'started' || last.subject !== payload.subject) {
      return;
    }
  }
  append(database, {
    ...payload,
    log,
    node,
    occurredAt: entry.occurredAt,
    recordedAt,
    sequence: entry.sequence,
    source: 'agent',
    ...(payload.event === 'started' && { attempt: entry.sequence }),
  });
}

const jobReasons: Record<Occurrence['event'], string> = {
  completed: 'The scheduled command exited successfully.',
  failed: 'The scheduled command failed.',
  missed: 'The Agent confirmed the scheduled start was missed.',
  overlap: 'An earlier invocation was still running.',
  started: 'The scheduled command started.',
  unknown: 'The outcome could not be established.',
};

/** A job survives Agent restarts. Match its outcome even if it arrives in another log. */
export function latestOccurrence(
  database: Database,
  node: NodeIdentity,
  { name, installation, scheduledAt }: Pick<Occurrence, 'name' | 'installation' | 'scheduledAt'>,
) {
  const row = database
    .query<{ evidence: string }, [string, string, string, string]>(
      `SELECT evidence FROM activity WHERE source = 'job' AND node = ? AND subject = ?
       AND json_extract(evidence, '$.occurrence.installation') = ?
       AND json_extract(evidence, '$.occurrence.scheduledAt') = ?
       ORDER BY position DESC LIMIT 1`,
    )
    .get(node, `jobs.schedule:${name}`, installation, scheduledAt);
  return row && evidenceSchema.parse(JSON.parse(row.evidence));
}

export function recordOccurrence(
  database: Database,
  node: NodeIdentity,
  log: string,
  entry: ReportEntry,
  recordedAt: string,
) {
  const occurrence = occurrenceSchema.parse(entry.payload);
  const { name, event } = occurrence;
  const previous = latestOccurrence(database, node, occurrence)?.occurrence;
  // A replacement log may replay the entire file. A definitive outcome stands.
  if (
    previous &&
    (event === 'started' ||
      event === previous.event ||
      (previous.event !== 'started' && previous.event !== 'unknown'))
  ) {
    return;
  }
  append(database, {
    event,
    log,
    node,
    occurredAt: entry.occurredAt,
    occurrence,
    reason: jobReasons[event],
    recordedAt,
    sequence: entry.sequence,
    source: 'job',
    subject: `jobs.schedule:${name}`,
  });
}

/** Hub recording order is stable even when a Node's clock goes backwards. */
export function readActivity(
  database: Database,
  node: NodeIdentity,
  limit = 100,
  before?: number,
): ActivityRecord[] {
  return database
    .query<
      {
        position: number;
        source: Activity['source'];
        subject: string;
        event: Activity['event'];
        occurredAt: string;
        recordedAt: string;
        evidence: string;
      },
      [string, number, number]
    >(`SELECT position, source, subject, event, occurred_at AS occurredAt, recorded_at AS recordedAt, evidence
    FROM activity WHERE node = ? AND position <= ? ORDER BY position DESC LIMIT ?`)
    .all(node, before === undefined ? Number.MAX_SAFE_INTEGER : before - 1, limit)
    .toReversed()
    .map(({ evidence, ...row }) =>
      Object.assign(row, { node }, evidenceSchema.parse(JSON.parse(evidence))),
    );
}

function operationReason(status: OperationPayload, neverRan: boolean) {
  switch (status.status) {
    case 'working': {
      return 'Waiting for the Hub to acknowledge the operation.';
    }
    case 'completed': {
      return 'The operation reached its desired state.';
    }
    case 'failed': {
      if (neverRan) {
        return 'The operation never started before the Agent stopped.';
      }
      if (status.interrupted) {
        return activityReason(`The outcome is unknown. ${status.detail}`);
      }
      return status.reason ?? activityReason(status.detail);
    }
    case 'skipped': {
      return status.reason ?? activityReason(status.detail);
    }
    default: {
      return status satisfies never;
    }
  }
}

/** Only the run folder has checked that this is a pushed operation of this Node. */
export function recordOperationActivity(
  database: Database,
  node: NodeIdentity,
  log: string,
  entry: ReportEntry,
  recordedAt: string,
  status: OperationPayload,
  neverRan = false,
) {
  append(database, {
    event: status.status === 'failed' && status.interrupted ? 'interrupted' : status.status,
    log,
    node,
    occurredAt: entry.occurredAt,
    reason: operationReason(status, neverRan),
    recordedAt,
    run: status.run,
    sequence: entry.sequence,
    source: 'operator',
    subject: redactText(status.operation),
    ...(status.status === 'working' && status.from && { from: status.from }),
    ...(status.status === 'working' && status.candidate && { candidate: status.candidate }),
    ...(status.status === 'completed' && status.to && { to: status.to }),
  });
}

/**
 * Logs each change a pushed run carries out, in the transaction that records the run pending, so
 * the change appears before any outcome of its operation. The provider, item and detail
 * are redacted as an operation's detail is, and the subject as the operation's other entries redact
 * it; the action is one of the plan's fixed action names.
 */
export function recordPlannedChanges(
  database: Database,
  node: NodeIdentity,
  run: string,
  changes: readonly (PlannedChange & { readonly operation: string })[],
  at: string,
) {
  for (const { operation, action, detail, item, provider } of changes) {
    append(database, {
      change: {
        action,
        detail: redactText(detail),
        item: redactText(item),
        provider: redactText(provider),
      },
      event: 'planned',
      node,
      occurredAt: at,
      reason:
        'The run carries out this change. The entries for its subject that follow give the outcome.',
      recordedAt: at,
      run,
      source: 'operator',
      subject: redactText(operation),
    });
  }
}

export function recordStoppedActivity(
  database: Database,
  node: NodeIdentity,
  run: string,
  operation: string,
  event: 'interrupted' | 'skipped',
  detail: string,
  at: string,
) {
  append(database, {
    event,
    node,
    occurredAt: at,
    reason: activityReason(detail),
    recordedAt: at,
    run,
    source: 'operator',
    subject: redactText(operation),
  });
}

/** No outcome in the next log can settle an attempt in the log the Node left. */
export function interruptIndependentActivity(
  database: Database,
  node: NodeIdentity,
  log: string,
  at: string,
) {
  const unfinished = database.query<{ subject: string; attempt: number }, [string, string]>(
    `SELECT subject, json_extract(evidence, '$.attempt') AS attempt, MAX(position)
     FROM activity WHERE source = 'agent' AND node = ? AND json_extract(evidence, '$.log') = ?
     GROUP BY attempt HAVING event = 'started' ORDER BY attempt`,
  );
  for (const { subject, attempt } of unfinished.all(node, log)) {
    append(database, {
      attempt,
      event: 'interrupted',
      log,
      node,
      occurredAt: at,
      reason: 'The Agent log changed. The outcome is unknown.',
      recordedAt: at,
      source: 'agent',
      subject,
    });
  }
}

export function recordNetworkHold(
  database: Database,
  { node, operation, run }: NetworkBarrier & { readonly node: NodeIdentity },
  event: 'held' | 'hold-changed' | 'cleared',
  reason: string,
  at: string,
) {
  append(database, {
    event,
    node,
    occurredAt: at,
    operation: redactText(operation),
    reason: activityReason(reason),
    recordedAt: at,
    run,
    source: 'operator',
    subject: 'network:recovery',
  });
}

/** Records that the pairing of `node` was replaced or revoked, and in `reason` what the Hub set aside. */
export function recordPairingEnd(
  database: Database,
  node: NodeIdentity,
  event: 'replaced' | 'revoked',
  reason: string,
  at: string,
) {
  append(database, {
    event,
    node,
    occurredAt: at,
    reason: activityReason(reason),
    recordedAt: at,
    source: 'operator',
    subject: 'pairing',
  });
}

/** Whether the Hub recorded, from `since` to `until`, that it cleared the hold of `operation` of `run`. */
export function clearedNetworkHold(
  database: Database,
  { node, operation, run }: NetworkBarrier & { readonly node: NodeIdentity },
  since: string,
  until: string,
): boolean {
  return (
    database
      .query(
        `SELECT 1 FROM activity WHERE node = ? AND subject = 'network:recovery' AND event = 'cleared'
           AND recorded_at BETWEEN ? AND ?
           AND json_extract(evidence, '$.run') = ? AND json_extract(evidence, '$.operation') = ?`,
      )
      .get(node, since, until, run, redactText(operation)) !== null
  );
}

type HoldPlan = Pick<PlanView, 'held' | 'node' | 'plannedAt'>;

function holdReason({ reason, needsSudo }: HoldPlan['held'][number]) {
  if (needsSudo) {
    return `needs sudo (${needsSudo})`;
  }
  if (reason.kind === 'requires-held') {
    return describeHoldReason({ ...reason, operation: redactText(reason.operation) });
  }
  return describeHoldReason(reason);
}

/** The complete hold set of an apply or its catch-up. A read-only plan never gets here. */
export function recordApplyHolds(database: Database, plan: HoldPlan, recordedAt: string) {
  const { node, plannedAt: occurredAt } = plan;
  const previous = database
    .query<{ subject: string; evidence: string; reason: string }, [string]>(
      `SELECT subject, evidence, json_extract(evidence, '$.reason') AS reason, MAX(position)
     FROM activity WHERE source = 'operator' AND node = ? AND subject <> 'network:recovery' AND event IN ('held','hold-changed','cleared')
     GROUP BY subject HAVING event <> 'cleared'`,
    )
    .all(node);
  const active = new Map(previous.map((row) => [row.subject, row]));
  const versions = plan.held.some((held) => held.id.startsWith('packages.item:'))
    ? capturedVersions(nodeStateStore(database).get(node)?.state.packages)
    : undefined;
  const base = { node, occurredAt, recordedAt, source: 'operator' as const };
  for (const held of plan.held) {
    const subject = redactText(held.id);
    const reason = activityReason(holdReason(held));
    const before = active.get(subject);
    const evidence = { reason, ...versions?.get(held.id) };
    if (before?.evidence !== canonicalJson(evidence)) {
      append(database, {
        ...base,
        event: before === undefined ? 'held' : 'hold-changed',
        ...evidence,
        subject,
      });
    }
    active.delete(subject);
  }
  for (const [subject, { reason }] of active) {
    append(database, { ...base, event: 'cleared', reason, subject });
  }
}
