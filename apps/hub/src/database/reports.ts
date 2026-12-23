import type { Database } from 'bun:sqlite';

import type { CredentialHash } from '@handspike/api/credential.js';
import type { DriftSnapshot } from '@handspike/api/drift.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { JsonValue } from '@handspike/api/json.js';
import { observedPayloadSchema, verifyChain } from '@handspike/api/report.js';
import type { HeldEntry, Report, ReportAnswer, ReportEntry } from '@handspike/api/report.js';
import { assertInstant } from '@handspike/service/migrations.js';

import {
  interruptIndependentActivity,
  recordIndependentActivity,
  recordOccurrence,
} from './activity.js';
import { takeUpHold } from './network-hold.js';
import { pairingOf } from './pairing.js';
import { runFolder } from './runs.js';
import { readJsonObject } from './stores.js';

// Recording the Agent's reports. Each report is recorded in one transaction: its
// entries, the Node state its `observed` entries fold into, the run records its `run` and
// `operation` entries fold into (`./runs.ts`), a gap when it brings a new log, with the
// runs that log change loses, the facts of the Node's last report, and the build target it names. The reads of all of these
// are in `./stores.ts` and `./runs.ts`. A report that is recorded without a conflict and carries
// drift replaces the Node's drift snapshot with it; drift plans and pushes nothing.

/** How far ahead of the Hub's time, in milliseconds, an entry's own time may be without a problem. */
export const allowedClockSkew = 5 * 60 * 1000;

/**
 * Records `report` from `node` and returns the answer: the last entry the Hub holds from the
 * report's log, `recorded`, or a `log_conflict` when the Agent's log and the Hub's have forked. With
 * `agent`, the hash of the credential the report came with, it records nothing and answers `unpaired`
 * once that credential is not the Node's: its pairing can end while the report uploads.
 */
export type RecordReport = {
  (node: NodeIdentity, report: Report): ReportAnswer;
  (node: NodeIdentity, report: Report, agent: CredentialHash): ReportAnswer | Unpaired;
};
export type Unpaired = { readonly outcome: 'unpaired' };

type LogRow = { log: string };
type EntryRow = { sequence: number; digest: string | null };
type StateRow = { log: string; sequence: number | null; state: string };

// How the entries of a report ended: all recorded or ignored, or stopped at a conflict.
type EntriesOutcome = 'recorded' | 'conflict';

// Says how far `aheadMs` is, in whole minutes and seconds, such as `6 minutes` or `5 minutes 30 seconds`.
function describeAhead(aheadMs: number): string {
  const seconds = Math.floor(aheadMs / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} minutes` : `${minutes} minutes ${rest} seconds`;
}

/**
 * The report's problem, measured against the Hub's time `now`: the first entry timed more than
 * `allowedClockSkew` ahead of it, or `undefined` when none is.
 */
function clockProblem(report: Report, now: string): string | undefined {
  for (const entry of report.entries) {
    const ahead = Date.parse(entry.occurredAt) - Date.parse(now);
    if (ahead > allowedClockSkew) {
      return `Entry ${entry.sequence} of log ${report.log.identity} is timed ${entry.occurredAt}, ${describeAhead(ahead)} ahead of the Hub's time ${now}. Correct the clock of the Node or the Hub.`;
    }
  }
  return undefined;
}

/** The capture source an entry's payload is the result of, which Node state is keyed by. */
function sourceOf(entry: ReportEntry): string {
  return observedPayloadSchema.parse(entry.payload).provider;
}

/**
 * The Hub's report recorder over `database`, reading the Hub's time from `now`, which returns an
 * instant in `toISOString` form. The report must have passed `reportSchema`; a chain of digests
 * that `verifyChain` refuses throws `RangeError` and records nothing, since the route answers it
 * as malformed before it gets here.
 */
export function reportRecorder(database: Database, now: () => string): RecordReport {
  const runs = runFolder(database);
  const currentLog = database.query<LogRow, [string]>(
    'SELECT log FROM node_log WHERE node = ? ORDER BY heard DESC LIMIT 1',
  );
  const heardLog = database.query<LogRow, [string, string]>(
    'SELECT log FROM node_log WHERE node = ? AND log = ?',
  );
  const insertLog = database.query(
    `INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
     VALUES (?, ?, ?, ?, ?, (SELECT COALESCE(MAX(heard), 0) + 1 FROM node_log))`,
  );
  const insertGap = database.query(
    `INSERT INTO gap (node, heard_at, previous_log, previous_sequence, log, created_at, origin)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const lastEntry = database.query<EntryRow, [string, string]>(
    'SELECT sequence, digest FROM state_shift WHERE node = ? AND log = ? ORDER BY sequence DESC LIMIT 1',
  );
  const entryAt = database.query<EntryRow, [string, string, number]>(
    'SELECT sequence, digest FROM state_shift WHERE node = ? AND log = ? AND sequence = ?',
  );
  const insertEntry = database.query(
    `INSERT INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, digest, arrival)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(arrival), 0) + 1 FROM state_shift))`,
  );
  const readState = database.query<StateRow, [string]>(
    'SELECT log, sequence, state FROM node_state WHERE node = ?',
  );
  const writeState = database.query(
    `INSERT INTO node_state (node, log, sequence, state) VALUES (?, ?, ?, ?)
     ON CONFLICT (node) DO UPDATE
       SET log = excluded.log, sequence = excluded.sequence, state = excluded.state`,
  );
  const writeFacts = database.query(
    `INSERT INTO node_report (node, heard_at, instance, agent_version, cli_version,
       interval_seconds, formulas, completed_attempts, problem, home, platform)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (node) DO UPDATE SET
       heard_at = excluded.heard_at, instance = excluded.instance,
       agent_version = excluded.agent_version, cli_version = excluded.cli_version,
       interval_seconds = excluded.interval_seconds, formulas = excluded.formulas,
       completed_attempts = excluded.completed_attempts,
       home = excluded.home, platform = excluded.platform,
       problem = CASE WHEN ? THEN excluded.problem ELSE node_report.problem END`,
  );

  // The Node's build target, when the report names one (migration 11): the update call's binaries
  // are chosen by it.
  const writeTarget = database.query(
    `INSERT INTO node_target (node, target, source, recorded_at) VALUES (?, ?, 'report', ?)
     ON CONFLICT (node) DO UPDATE SET
       target = excluded.target, source = excluded.source, recorded_at = excluded.recorded_at`,
  );

  const heldDriftThings = database.query<
    { thing: string; outcome: string; heard_at: string },
    [string]
  >('SELECT thing, outcome, heard_at FROM node_drift_thing WHERE node = ?');
  const clearDriftThings = database.query('DELETE FROM node_drift_thing WHERE node = ?');
  const clearDrift = database.query('DELETE FROM node_drift WHERE node = ?');
  const writeDrift = database.query(
    `INSERT INTO node_drift (node, heard_at, checked_at, omitted, retired_omitted) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (node) DO UPDATE SET
       heard_at = excluded.heard_at, checked_at = excluded.checked_at, omitted = excluded.omitted,
       retired_omitted = excluded.retired_omitted`,
  );
  const heldRetiredThings = database.query<{ thing: string; heard_at: string }, [string]>(
    'SELECT thing, heard_at FROM node_retired_thing WHERE node = ?',
  );
  const clearRetiredThings = database.query('DELETE FROM node_retired_thing WHERE node = ?');
  const insertRetiredThing = database.query(
    `INSERT INTO node_retired_thing (node, thing, formula, formula_version, since, heard_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const insertDriftThing = database.query(
    `INSERT INTO node_drift_thing (node, thing, formula, formula_version, outcome, detail, since, heard_at, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  // Replaces the Node's drift with the report's snapshot. A thing keeps the time the Hub first
  // heard it while it is in the snapshot before with the same outcome; any other thing, one that
  // changed outcome or was absent or omitted before, is heard now. The things whose formula was
  // retired are replaced the same way, each keeping the time it was first heard as retired.
  function keepDrift(node: NodeIdentity, snapshot: DriftSnapshot, at: string): void {
    const before = new Map(heldDriftThings.all(node).map((row) => [row.thing, row] as const));
    const retiredBefore = new Map(
      heldRetiredThings.all(node).map((row) => [row.thing, row.heard_at] as const),
    );
    clearDriftThings.run(node);
    clearRetiredThings.run(node);
    writeDrift.run(
      node,
      at,
      snapshot.checkedAt,
      snapshot.omitted,
      snapshot.retired?.omitted ?? null,
    );
    for (const each of snapshot.retired?.things ?? []) {
      insertRetiredThing.run(
        node,
        each.thing,
        each.formula,
        each.formulaVersion,
        each.since,
        retiredBefore.get(each.thing) ?? at,
      );
    }
    for (const each of snapshot.things) {
      const previous = before.get(each.thing);
      insertDriftThing.run(
        node,
        each.thing,
        each.formula,
        each.formulaVersion,
        each.outcome,
        each.detail,
        each.since,
        previous?.outcome === each.outcome ? previous.heard_at : at,
        each.reason ?? null,
      );
    }
  }

  // The last entry the Hub holds from the log, as an answer names it. An entry recorded before
  // digests existed has none to name, so the answer names none; `record` answers every report
  // under such a log as a conflict.
  function lastHeld(node: NodeIdentity, log: string): HeldEntry | undefined {
    const row = lastEntry.get(node, log);
    return row === null || row.digest === null
      ? undefined
      : { digest: row.digest, sequence: row.sequence };
  }

  function answer(node: NodeIdentity, report: Report, outcome: EntriesOutcome): ReportAnswer {
    const log = report.log.identity;
    const last = lastHeld(node, log);
    const held = last === undefined ? {} : { last };
    return outcome === 'recorded'
      ? { ...held, log, outcome: 'recorded' }
      : { ...held, code: 'log_conflict', log };
  }

  // Records the report's log as the Node's current one, with a gap after the log before it when
  // there was one, and starts the Node's state over from nothing.
  function startLog(
    node: NodeIdentity,
    report: Report,
    previous: string | undefined,
    at: string,
  ): void {
    const { createdAt, identity, origin } = report.log;
    const originText = canonicalJson(origin, 'origin');
    insertLog.run(node, identity, createdAt, originText, at);
    if (previous !== undefined) {
      const last = lastEntry.get(node, previous);
      interruptIndependentActivity(database, node, previous, at);
      insertGap.run(node, at, previous, last?.sequence ?? null, identity, createdAt, originText);
    }
    writeState.run(node, identity, null, '{}');
    // Drift says how things on the Node departed from what the Agent of the earlier log had reached. A
    // machine paired in place of another starts with none, and an Agent that goes on reports its own.
    clearDriftThings.run(node);
    clearRetiredThings.run(node);
    clearDrift.run(node);
    // The Node left every other log, so a run accepted under one that the Hub does not hold as
    // ended is lost.
    runs.loseLeftRuns(node, at);
  }

  // Records the report's entries in order, each only if it follows the last entry the Hub holds
  // from the log, and folds them into the Node's state and its runs. An entry the Hub holds with
  // the same digest is ignored; one it holds with another, or an `after` it holds with another,
  // stops the report as a conflict, and so does a fork: other content at a place an
  // answer to a push or a withdrawal named, in any entry or `after`, held or not, or an acceptance
  // no honest log holds. An entry past the next sequence stops it without one.
  function recordEntries(node: NodeIdentity, report: Report, at: string): EntriesOutcome {
    const log = report.log.identity;
    const { after } = report;
    if (after !== undefined) {
      const held = entryAt.get(node, log, after.sequence);
      if (
        (held !== null && held.digest !== after.digest) ||
        runs.conflictsWithAnswer(node, log, after.sequence, after.digest)
      ) {
        return 'conflict';
      }
    }
    const fold = runs.report(node, log, at);
    const stateRow = readState.get(node);
    if (stateRow === null || stateRow.log !== log) {
      throw new Error(`The Node state of ${node} does not reflect its current log ${log}.`);
    }
    const state: Record<string, JsonValue> = { ...readJsonObject(stateRow.state) };
    let lastSequence = lastEntry.get(node, log)?.sequence ?? 0;
    let outcome: EntriesOutcome = 'recorded';
    for (const entry of report.entries) {
      if (entry.sequence <= lastSequence) {
        if (
          entryAt.get(node, log, entry.sequence)?.digest !== entry.digest ||
          runs.conflictsWithAnswer(node, log, entry.sequence, entry.digest)
        ) {
          outcome = 'conflict';
          break;
        }
        continue;
      }
      if (entry.sequence !== lastSequence + 1) {
        break;
      }
      if (fold.isFork(entry)) {
        outcome = 'conflict';
        break;
      }
      const payloadText = canonicalJson(entry.payload, 'payload');
      insertEntry.run(
        node,
        log,
        entry.sequence,
        entry.occurredAt,
        at,
        entry.kind,
        payloadText,
        entry.digest,
      );
      if (entry.kind === 'observed') {
        state[sourceOf(entry)] = entry.payload;
      } else if (entry.kind === 'activity') {
        recordIndependentActivity(database, node, log, entry, at);
      } else if (entry.kind === 'occurrence') {
        recordOccurrence(database, node, log, entry, at);
      } else {
        fold.fold(entry);
      }
      lastSequence = entry.sequence;
    }
    if (lastSequence !== (stateRow.sequence ?? 0)) {
      writeState.run(node, log, lastSequence, canonicalJson(state, 'state'));
    }
    return outcome;
  }

  function keepFacts(node: NodeIdentity, report: Report, at: string): void {
    const { completedAttempts, formulas, instance, intervalSeconds, versions } = report;
    writeFacts.run(
      node,
      at,
      instance,
      versions.agent,
      versions.cli ?? null,
      intervalSeconds,
      canonicalJson(formulas, 'formulas'),
      canonicalJson(completedAttempts, 'completedAttempts'),
      clockProblem(report, at) ?? null,
      report.node?.home ?? null,
      report.node?.platform ?? null,
      // A report that carries no entries leaves the last report problem as it was.
      report.entries.length > 0 ? 1 : 0,
    );
    if (versions.target !== undefined) {
      writeTarget.run(node, versions.target, at);
    }
  }

  const record = database.transaction((node: NodeIdentity, report: Report): ReportAnswer => {
    const at = now();
    assertInstant('now', at);
    const log = report.log.identity;
    const current = currentLog.get(node)?.log;
    if (current !== log) {
      if (heardLog.get(node, log) !== null) {
        // A log the Node used before its current one: a report from a process that no longer
        // runs, or an Agent put back. Nothing of it is recorded.
        return answer(node, report, 'conflict');
      }
      startLog(node, report, current, at);
    }
    // The report is under the current log or a new one, so its facts are kept.
    keepFacts(node, report, at);
    if (current === log && lastEntry.get(node, log)?.digest === null) {
      // The last entry the Hub holds from the log came before digests (migration 3), so nothing
      // shows the Agent's log continues it. No entry is recorded, and the Agent starts a new log.
      return answer(node, report, 'conflict');
    }
    const outcome = recordEntries(node, report, at);
    // After the entries, which say more of a change the Hub knows of.
    if (report.networkHold !== undefined) {
      takeUpHold(database, node, report.networkHold, at);
    }
    if (outcome === 'recorded' && report.drift !== undefined) {
      keepDrift(node, report.drift, at);
    }
    return answer(node, report, outcome);
  });

  const recordFrom = database.transaction(
    (node: NodeIdentity, report: Report, agent: CredentialHash): ReportAnswer | Unpaired =>
      pairingOf(database, node) === agent ? record(node, report) : { outcome: 'unpaired' },
  );

  function recordReport(node: NodeIdentity, report: Report): ReportAnswer;
  function recordReport(
    node: NodeIdentity,
    report: Report,
    agent: CredentialHash,
  ): ReportAnswer | Unpaired;
  function recordReport(node: NodeIdentity, report: Report, agent?: CredentialHash) {
    const broken = verifyChain(report.after?.digest, report.entries);
    if (broken !== undefined) {
      throw new RangeError(`Entry ${broken} of the report does not chain to the one before it.`);
    }
    return agent === undefined
      ? record.immediate(node, report)
      : recordFrom.immediate(node, report, agent);
  }
  return recordReport;
}
