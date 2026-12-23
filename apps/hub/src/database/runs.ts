import type { Database } from 'bun:sqlite';

import {
  logIdentitySchema,
  nodeIdentitySchema,
  runIdentitySchema,
} from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { ReportEntry } from '@handspike/api/report.js';
import { mayStillRun, operationPayloadSchema, runPayloadSchema } from '@handspike/api/run.js';
import type { EntryPosition, RunOperation } from '@handspike/api/run.js';
import { procedureDown } from '@handspike/engine/formulas/procedures.js';
import { scriptMove, scriptMoveNames, scriptThing } from '@handspike/engine/formulas/scripts.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { needRaise, recordRaising } from '../store/state.js';
import {
  recordOperationActivity,
  recordPlannedChanges,
  recordStoppedActivity,
} from './activity.js';
import type { PlannedChange } from './activity.js';
import { forgetRolledBackInputs, procedureOf } from './attempts.js';
import { recordBarrier, settleBarrier } from './network-hold.js';
import type { ProcedureStageRef } from './procedures.js';
import { readJson } from './stores.js';

// The Hub's record of each run it pushes: the run and the outcome of its call, each
// operation's status as the Hub holds it, and the places in a Node's log that answers named before
// the Hub held them. The push and the withdrawal record what their calls got through `RunStore`;
// `./reports.ts` folds each report's `run` and `operation` entries in through `RunFolder`, in the
// report's transaction. Every time here is the Hub's, in `toISOString` form.

/** What the Hub holds of a run's call. */
export type RunOutcome = 'pending' | 'accepted' | 'refused' | 'unanswered' | 'withdrawn' | 'lost';

/** An operation's status as the Hub holds it. */
export type OperationStatus = 'pending' | 'working' | 'completed' | 'failed' | 'skipped';

/** One operation of a recorded run. The Hub keeps no inputs: they can carry secret values. */
export type RecordedOperation = Omit<RunOperation, 'inputs'> & {
  readonly reason?: 'needs-sudo' | 'sudo-password-refused' | 'sudo-validation-failed';
  readonly status: OperationStatus;
  /** The detail of the status the operation ended in, or `undefined` while it has not ended. */
  readonly detail: string | undefined;
  /**
   * A failure that may have changed the Node, or may still: the Agent stopped or the run was lost
   * mid-work, or a program may still run past its time limit.
   */
  readonly outcomeUnknown: boolean;
  /** A failure at the Agent's start of an operation that never had leave to start. */
  readonly neverRan: boolean;
  /** The Hub's time of the latest status. */
  readonly statusAt: string;
  /** The Agent's time of the latest status, or `undefined` for one the Hub decided itself. */
  readonly statusOccurredAt: string | undefined;
};

/** A run as the Hub records it. */
export type RunRecord = {
  readonly run: RunIdentity;
  readonly node: NodeIdentity;
  /** The log the push named, the Node's current log when the Hub pushed. */
  readonly log: LogIdentity;
  readonly outcome: RunOutcome;
  /** For a refused run, the Agent's refusal code, or why no connection could be made. */
  readonly refusal: string | undefined;
  /** For an accepted or lost run, the entry of its acceptance. */
  readonly accepted: EntryPosition | undefined;
  readonly recordedAt: string;
  /** When the Hub last recorded the outcome, `undefined` while the run is pending. */
  readonly settledAt: string | undefined;
  /** When the run's record ended: the Hub holds its `ended` entry, or it was lost. */
  readonly endedAt: string | undefined;
  /** The operations, in the push's order. */
  readonly operations: readonly RecordedOperation[];
};

/** A run in a Node's list of latest runs: how it ended, with how many operations ended each way. */
export type RunSummary = {
  readonly reason?: RecordedOperation['reason'];
  readonly run: RunIdentity;
  readonly outcome: RunOutcome;
  readonly recordedAt: string;
  readonly endedAt: string | undefined;
  /** `other` counts the operations that have not ended: pending or working. */
  readonly counts: {
    readonly completed: number;
    readonly failed: number;
    readonly skipped: number;
    readonly other: number;
  };
};

/** How an answer to a push or a withdrawal left the run's record. */
export type AnswerRecorded = 'recorded' | 'kept-place-only';

/** A change a run carries out, and the operation of the run that carries it out. */
export type RunChange = PlannedChange & { readonly operation: string };

export type RunStore = {
  /**
   * Records `run`, pushed under `log`, with every operation pending, before the call, and logs in
   * the same transaction each of `changes`, which the run carries out. `procedure` names the stage
   * whose work on the Node the run is. It raises the trust count, and can throw with the run
   * recorded, as `recordRaising` says.
   */
  recordPending: (
    node: NodeIdentity,
    run: RunIdentity,
    log: LogIdentity,
    operations: readonly RunOperation[],
    at: string,
    authorized?: boolean,
    changes?: readonly RunChange[],
    procedure?: ProcedureStageRef,
  ) => void;
  /**
   * Records an acceptance that the answer to a push or a withdrawal named. The place is kept for
   * the fork check whatever the run's state. Only a run still awaiting that answer changes: pending
   * for a push, unanswered for a withdrawal; an acceptance a report delivered first stands. It
   * becomes accepted there, and is lost at once when the Node has left that log or the Hub already
   * holds that place with other content.
   */
  recordAccepted: (
    node: NodeIdentity,
    run: RunIdentity,
    place: EntryPosition,
    answerTo: 'push' | 'withdrawal',
    at: string,
  ) => AnswerRecorded;
  /** Records the Agent's refusal of a pending push, or that no connection could be made: each operation is skipped. */
  recordRefused: (run: RunIdentity, refusal: string, detail: string, at: string) => void;
  /** Records that a pending push got no answer. */
  recordUnanswered: (run: RunIdentity, at: string) => void;
  /**
   * Records a withdrawal an answer named, at `place`, or with none for `log_changed`. The place is
   * kept; a run still unanswered becomes withdrawn, each operation skipped. A `log_changed` answer
   * comes from the Agent's new log, which it answers from without searching the old one, so its
   * detail says only that the current log does not hold the run.
   */
  recordWithdrawn: (
    node: NodeIdentity,
    run: RunIdentity,
    place: EntryPosition | undefined,
    at: string,
  ) => AnswerRecorded;
  /**
   * Holds every pending run of `node` as unanswered: whoever pushed it is gone, so it cannot know
   * where the call got. The caller holds the Node's push lock, so no live pusher has one pending.
   */
  holdPendingAsUnanswered: (node: NodeIdentity, at: string) => number;
  /**
   * Ends the pairing of `node` for every run pushed under it, and settles each that had not ended,
   * which it gives, oldest first. No report under that pairing can come any more: an operation at
   * work has an unknown outcome, and no other one started. The Hub sends none of it again.
   */
  endPairing: (node: NodeIdentity, at: string) => readonly RunIdentity[];
  /** The Nodes that have a pending run, in the order of their names. */
  nodesWithPendingRun: () => readonly NodeIdentity[];
  /**
   * A run of `node` that has not ended, or `undefined` when there is none: a pushed run that is
   * pending, unanswered, or accepted without an end, which the Agent carries, or a run the Hub
   * carries out itself without an end.
   */
  inProgress: (node: NodeIdentity) => { run: RunIdentity; carriedBy: 'agent' | 'hub' } | undefined;
  /**
   * The run of `node` whose end the Hub recorded last, a pushed run or one the Hub carries out
   * itself, with when the Hub recorded the end and how many of its operations failed or were
   * skipped; `undefined` when no run of the Node has ended. A lost run's end counts, and
   * so does the end of a rollout stage's run. A run of a stage's steps is left out: it is no attempt
   * at the Node's configuration.
   */
  lastEnded: (
    node: NodeIdentity,
  ) => { run: RunIdentity; endedAt: string; lacking: number } | undefined;
  /**
   * The newest operation of `node` that may still be at work, its outcome unknown, until an operator
   * who could know of it acts. A later apply whose run ended settles it, and so does
   * `settleUnknown`. For a run of a procedure, so does a later run or rollback of the same procedure
   * that ended on the Node. A run of another procedure settles nothing. A file or setting that was
   * cut off starts no program, so it is not one.
   */
  unknownOutcome: (
    node: NodeIdentity,
  ) => { run: RunIdentity; endedAt: string; operation: string } | undefined;
  /** Settles every unknown outcome of `node`: an operator applied since, and nothing was sent. */
  settleUnknown: (node: NodeIdentity, at: string) => void;
  /** A Node's runs whose call is pending or unanswered, oldest first. */
  awaiting: (
    node: NodeIdentity,
  ) => readonly { run: RunIdentity; outcome: 'pending' | 'unanswered' }[];
  get: (run: RunIdentity) => RunRecord | undefined;
  /** A Node's runs, in the order the Hub recorded them. */
  list: (node: NodeIdentity) => readonly RunRecord[];
  /** A Node's latest `limit` runs, newest first. */
  latest: (node: NodeIdentity, limit: number) => readonly RunSummary[];
};

type RunRow = {
  identity: string;
  node: string;
  log: string;
  outcome: RunOutcome;
  refusal: string | null;
  accepted_log: string | null;
  accepted_sequence: number | null;
  accepted_digest: string | null;
  recorded_at: string;
  recorded: number;
  settled_at: string | null;
  ended_at: string | null;
  pairing_ended_at: string | null;
};

type OperationRow = {
  reason: NonNullable<RecordedOperation['reason']> | null;
  operation: string;
  formula: string;
  formula_version: number;
  requires: string;
  attended: number;
  barrier: number;
  network: RunOperation['network'] | null;
  status: OperationStatus;
  detail: string | null;
  outcome_unknown: number;
  never_ran: number;
  status_at: string;
  status_occurred_at: string | null;
};

// The detail of each operation of a withdrawn run, when the Agent's current log holds its
// withdrawal: the Agent never accepted it there.
const neverAcceptedDetail =
  'The run was withdrawn: its push got no answer, and the Agent never accepted it.';

// The detail when the withdrawal could not say the Agent never accepted the run: the Agent answered
// `log_changed`, or answered from a later log than the push's. The Hub cannot tell what the Agent's
// earlier log held, only that no operation started, since none had its working entry held.
const logChangedDetail =
  "The run was withdrawn: its push got no answer, and the Agent's log changed since the push, so the run is never pushed again. None of it was carried out: no operation starts before the Hub holds its working entry, and the Hub held none for this run.";

// The detail of each operation of a run whose push got no answer before its pairing ended.
const pairingEndedDetail =
  'The run was set aside: the pairing it was pushed under ended before the push got an answer. None of it was carried out: no operation starts before the Hub holds its working entry, and the Hub held none for this run.';

const isAwaiting = (outcome: RunOutcome): outcome is 'pending' | 'unanswered' =>
  outcome === 'pending' || outcome === 'unanswered';

const samePlace = (row: RunRow, place: EntryPosition): boolean =>
  row.accepted_log === place.log &&
  row.accepted_sequence === place.sequence &&
  row.accepted_digest === place.digest;

// The statements over the run tables that the store and the folder share.
function runStatements(database: Database) {
  const findRun = database.query<RunRow, [string]>('SELECT * FROM run WHERE identity = ?');
  const markOutcome = database.query(
    'UPDATE run SET outcome = ?, refusal = ?, settled_at = ? WHERE identity = ?',
  );
  const markAccepted = database.query(
    `UPDATE run SET outcome = ?, accepted_log = ?, accepted_sequence = ?, accepted_digest = ?,
       settled_at = ?, ended_at = ?
     WHERE identity = ?`,
  );
  const markLost = database.query(
    "UPDATE run SET outcome = 'lost', settled_at = ?, ended_at = ? WHERE identity = ?",
  );
  const markEnded = database.query('UPDATE run SET ended_at = ? WHERE identity = ?');
  type Stopped = { operation: string; position: number };
  const skip = database.query<Stopped, [string, string, string]>(
    `UPDATE run_operation
     SET status = 'skipped', detail = ?, status_at = ?, status_occurred_at = NULL
     WHERE run = ? AND status IN ('pending', 'working') RETURNING operation, position`,
  );
  const failWorking = database.query<Stopped, [string, string, string]>(
    `UPDATE run_operation
     SET status = 'failed', detail = ?, outcome_unknown = 1, status_at = ?, status_occurred_at = NULL
     WHERE run = ? AND status = 'working' RETURNING operation, position`,
  );
  const leftRuns = database.query<{ identity: string; accepted_log: string }, [string, string]>(
    `SELECT identity, accepted_log FROM run
     WHERE node = ? AND outcome = 'accepted' AND ended_at IS NULL AND accepted_log <> ?
     ORDER BY recorded`,
  );
  const currentLog = database.query<{ log: string }, [string]>(
    'SELECT log FROM node_log WHERE node = ? ORDER BY heard DESC LIMIT 1',
  );
  const heldDigest = database.query<{ digest: string | null }, [string, string, number]>(
    'SELECT digest FROM state_shift WHERE node = ? AND log = ? AND sequence = ?',
  );
  const keepPlace = database.query(
    `INSERT INTO answered_place (node, log, sequence, digest, run, event, learned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (node, log, sequence, digest) DO NOTHING`,
  );

  // Only the Hub sees a lost run or a refused or withdrawn push. Keep its decisions
  // in the same transaction as the statuses, in operation order.
  function stopOperations(
    event: 'skipped' | 'interrupted',
    detail: string,
    at: string,
    run: string,
  ) {
    const statement = event === 'skipped' ? skip : failWorking;
    const stopped = statement.all(detail, at, run);
    const node = nodeIdentitySchema.parse(findRun.get(run)!.node);
    for (const { operation } of stopped.toSorted((a, b) => a.position - b.position)) {
      recordStoppedActivity(database, node, run, operation, event, detail, at);
    }
  }

  function skipUndecided(detail: string, at: string, run: string) {
    stopOperations('skipped', detail, at, run);
  }

  // Ends a run whose acceptance left the Node's log, saying `why` in a clause: an
  // operation the Hub holds as working may have run, so it is failed with its outcome unknown;
  // every other undecided one never started.
  function lose(run: string, why: string, at: string): void {
    stopOperations(
      'interrupted',
      `The run was lost while this operation was working, before the Hub held how it ended: ${why}. Whether it changed the Node is unknown.`,
      at,
      run,
    );
    skipUndecided(`The run was lost before this operation started: ${why}.`, at, run);
    markLost.run(at, at, run);
  }

  /** Ends every accepted run of `node` under a log that is not its current one, and not ended. */
  function loseLeftRuns(node: NodeIdentity, at: string): void {
    const current = currentLog.get(node)?.log;
    if (current === undefined) {
      return;
    }
    for (const row of leftRuns.all(node, current)) {
      lose(row.identity, `the Node left the log ${row.accepted_log}`, at);
    }
  }

  return {
    findRun,
    heldDigest,
    keepPlace,
    lose,
    loseLeftRuns,
    markAccepted,
    markEnded,
    markLost,
    markOutcome,
    skipUndecided,
  };
}

// The key of an operation of a run, among the operations a report holds `working` entries for.
const operationKey = (run: string, operation: string): string => `${run}\n${operation}`;

function readOperation(row: OperationRow): RecordedOperation {
  const requires = readJson(row.requires);
  if (!Array.isArray(requires) || !requires.every((each) => typeof each === 'string')) {
    throw new TypeError(
      'An operation’s requirements in the database are not a list of identities.',
    );
  }
  return {
    attended: row.attended === 1,
    barrier: row.barrier === 1,
    ...(row.network && { network: row.network }),
    detail: row.detail ?? undefined,
    ...(row.reason ? { reason: row.reason } : {}),
    formula: row.formula,
    formulaVersion: row.formula_version,
    id: row.operation,
    neverRan: row.never_ran === 1,
    outcomeUnknown: row.outcome_unknown === 1,
    requires,
    status: row.status,
    statusAt: row.status_at,
    statusOccurredAt: row.status_occurred_at ?? undefined,
  };
}

/** A run that carries out declarations of the Node: an apply, or a rollout stage's part. */
const carriesConfiguration = `(procedure_run IS NULL OR EXISTS (SELECT 1 FROM procedure_stage AS each
  WHERE each.procedure_run = run.procedure_run AND each.stage = run.procedure_stage
    AND each.work = 'rollout'))`;

/** The name of the procedure that the run in `table` is of, or NULL for an apply. */
const procedureOfRun = (table: 'run' | 'later') =>
  `(SELECT procedure FROM procedure_run WHERE identity = ${table}.procedure_run)`;

export function isRetirement(operation: { formula: string; inputs: unknown }) {
  const { inputs } = operation;
  return (
    (operation.formula === 'scripts.step' || operation.formula === 'packages.item') &&
    typeof inputs === 'object' &&
    inputs !== null &&
    'retire' in inputs &&
    inputs.retire === true
  );
}

// Derive the mark in push order from the folded history. Replay and restart
// use the same rows. A late report for older work cannot undo a newer decision. A procedure's step
// or its down is no part of the Node's configuration, so its need is no need of the Node. A need found
// under an ended pairing says nothing of the machine that holds the Node's name now.
export function discoveredNeeds(database: Database, node: NodeIdentity) {
  const rows = database
    .query<{ operation: string; formula: string }, [string]>(`
      SELECT operation, formula FROM (
        SELECT operation, formula, reason,
          row_number() OVER (PARTITION BY formula, operation ORDER BY recorded DESC) AS position
        FROM run_operation JOIN run ON run.identity = run_operation.run
        WHERE node = ? AND pairing_ended_at IS NULL AND formula NOT IN ('procedures.step', 'procedures.down') AND (reason = 'needs-sudo' OR (authorized = 1 AND status = 'completed'))
      ) WHERE position = 1 AND reason = 'needs-sudo'`)
    .all(node);
  return new Map(rows.map((row) => [row.operation, row.formula]));
}

export function runStore(database: Database): RunStore {
  const statements = runStatements(database);
  const { findRun, heldDigest, keepPlace, markAccepted, markOutcome, skipUndecided } = statements;
  const insertRun = database.query(
    `INSERT INTO run (identity, node, log, outcome, refusal, recorded_at, recorded,
       procedure_run, procedure_stage)
     VALUES (?, ?, ?, 'pending', NULL, ?, (SELECT COALESCE(MAX(recorded), 0) + 1 FROM run), ?, ?)`,
  );
  const insertOperation = database.query(
    `INSERT INTO run_operation (run, position, operation, formula, formula_version, requires,
       attended, barrier, network, authorized,status, detail, status_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`,
  );
  const pendingToUnanswered = database.query(
    "UPDATE run SET outcome = 'unanswered', settled_at = ? WHERE node = ? AND outcome = 'pending'",
  );
  const unsettledRuns = database.query<{ identity: string; outcome: RunOutcome }, [string]>(
    `SELECT identity, outcome FROM run
     WHERE node = ? AND (outcome IN ('pending', 'unanswered') OR (outcome = 'accepted' AND ended_at IS NULL))
     ORDER BY recorded`,
  );
  const markPairingEnded = database.query(
    'UPDATE run SET pairing_ended_at = ? WHERE node = ? AND pairing_ended_at IS NULL',
  );
  const pendingNodes = database.query<{ node: string }, []>(
    "SELECT DISTINCT node FROM run WHERE outcome = 'pending' ORDER BY node",
  );
  const agentRunInProgress = database.query<{ identity: string }, [string]>(
    `SELECT identity FROM run
     WHERE node = ? AND (outcome IN ('pending', 'unanswered') OR (outcome = 'accepted' AND ended_at IS NULL))
     ORDER BY recorded LIMIT 1`,
  );
  const hubRunInProgress = database.query<{ identity: string }, [string]>(
    'SELECT identity FROM hub_run WHERE node = ? AND ended_at IS NULL ORDER BY recorded LIMIT 1',
  );
  const lastEndedRun = database.query<
    { identity: string; ended_at: string; lacking: number },
    [string]
  >(
    `SELECT identity, ended_at, (SELECT COUNT(*) FROM run_operation
       WHERE run = run.identity AND status IN ('failed', 'skipped')) AS lacking
     FROM run WHERE node = ?1 AND ended_at IS NOT NULL AND ${carriesConfiguration}
     UNION ALL
     SELECT identity, ended_at, (SELECT COUNT(*) FROM hub_run_operation
       WHERE run = hub_run.identity AND status IN ('failed', 'skipped')) AS lacking
     FROM hub_run WHERE node = ?1 AND ended_at IS NOT NULL
     ORDER BY ended_at DESC LIMIT 1`,
  );
  const lastUnknown = database.query<
    { identity: string; ended_at: string; formula: string; operation: string },
    [string]
  >(
    `SELECT identity, ended_at, formula, operation
     FROM run JOIN run_operation ON run_operation.run = identity
     WHERE node = ? AND ended_at IS NOT NULL AND unknown_settled_at IS NULL AND outcome_unknown = 1
       AND NOT EXISTS (SELECT 1 FROM run AS later
         WHERE later.node = run.node AND later.recorded > run.recorded AND later.ended_at IS NOT NULL
           AND (later.procedure_run IS NULL OR ${procedureOfRun('later')} = ${procedureOfRun('run')}))
     ORDER BY recorded DESC, position`,
  );
  const settleUnknown = database.query(
    `UPDATE run SET unknown_settled_at = ?
     WHERE node = ? AND ended_at IS NOT NULL AND unknown_settled_at IS NULL
       AND EXISTS (SELECT 1 FROM run_operation WHERE run = identity AND outcome_unknown = 1)`,
  );
  const awaitingRuns = database.query<{ identity: string; outcome: RunOutcome }, [string]>(
    `SELECT identity, outcome FROM run WHERE node = ? AND outcome IN ('pending', 'unanswered')
     ORDER BY recorded`,
  );
  const nodeRuns = database.query<RunRow, [string]>(
    'SELECT * FROM run WHERE node = ? ORDER BY recorded',
  );
  const latestRuns = database.query<
    {
      identity: string;
      outcome: RunOutcome;
      recorded_at: string;
      ended_at: string | null;
      reason: OperationRow['reason'];
      completed: number;
      failed: number;
      skipped: number;
      other: number;
    },
    [string, number]
  >(
    `SELECT identity, outcome, recorded_at, ended_at,
       (SELECT reason FROM run_operation WHERE run=run.identity AND reason IS NOT NULL ORDER BY position LIMIT 1) AS reason,
       (SELECT COUNT(*) FROM run_operation WHERE run = run.identity AND status = 'completed') AS completed,
       (SELECT COUNT(*) FROM run_operation WHERE run = run.identity AND status = 'failed') AS failed,
       (SELECT COUNT(*) FROM run_operation WHERE run = run.identity AND status = 'skipped') AS skipped,
       (SELECT COUNT(*) FROM run_operation
         WHERE run = run.identity AND status IN ('pending', 'working')) AS other
     FROM run WHERE node = ? ORDER BY recorded DESC LIMIT ?`,
  );
  const runOperations = database.query<OperationRow, [string]>(
    'SELECT * FROM run_operation WHERE run = ? ORDER BY position',
  );

  const recordPending = (
    node: NodeIdentity,
    run: RunIdentity,
    log: LogIdentity,
    operations: readonly RunOperation[],
    at: string,
    authorized = false,
    changes: readonly RunChange[] = [],
    procedure?: ProcedureStageRef,
  ) => {
    needRaise(database);
    insertRun.run(run, node, log, at, procedure?.run ?? null, procedure?.stage ?? null);
    recordPlannedChanges(database, node, run, changes, at);
    for (const [position, operation] of operations.entries()) {
      insertOperation.run(
        run,
        position,
        operation.id,
        operation.formula,
        operation.formulaVersion,
        canonicalJson(operation.requires, 'requires'),
        operation.attended ? 1 : 0,
        operation.barrier ? 1 : 0,
        operation.network ?? null,
        authorized && !isRetirement(operation) ? 1 : 0,
        at,
      );
    }
  };

  const recordAccepted = database.transaction(
    (
      node: NodeIdentity,
      run: RunIdentity,
      place: EntryPosition,
      answerTo: 'push' | 'withdrawal',
      at: string,
    ): AnswerRecorded => {
      const row = findRun.get(run);
      if (row === null || row.node !== node) {
        throw new Error(`The Hub never pushed run ${run} to ${node}.`);
      }
      keepPlace.run(node, place.log, place.sequence, place.digest, run, 'accepted', at);
      if (row.outcome !== (answerTo === 'push' ? 'pending' : 'unanswered')) {
        return 'kept-place-only';
      }
      const held = heldDigest.get(node, place.log, place.sequence);
      if (held !== null && held.digest !== place.digest) {
        // The Node's log forked before the Hub learned of the acceptance, so the acceptance is no
        // longer in the Node's log: none of the run's `working` entries can ever be held.
        markAccepted.run('accepted', place.log, place.sequence, place.digest, at, null, run);
        statements.lose(
          run,
          `the Hub holds other content at the place of its acceptance, entry ${place.sequence} of log ${place.log}, so the Node's log forked`,
          at,
        );
        return 'recorded';
      }
      markAccepted.run('accepted', place.log, place.sequence, place.digest, at, null, run);
      statements.loseLeftRuns(node, at);
      return 'recorded';
    },
  );

  const recordWithdrawn = database.transaction(
    (
      node: NodeIdentity,
      run: RunIdentity,
      place: EntryPosition | undefined,
      at: string,
    ): AnswerRecorded => {
      const row = findRun.get(run);
      if (row === null || row.node !== node) {
        throw new Error(`The Hub never pushed run ${run} to ${node}.`);
      }
      if (place !== undefined) {
        keepPlace.run(node, place.log, place.sequence, place.digest, run, 'withdrawn', at);
      }
      if (row.outcome !== 'unanswered') {
        return 'kept-place-only';
      }
      markOutcome.run('withdrawn', null, at, run);
      // "Never accepted" holds only for the log the push named; a later log is all the Agent searched.
      const detail =
        place === undefined || place.log !== row.log ? logChangedDetail : neverAcceptedDetail;
      skipUndecided(detail, at, run);
      return 'recorded';
    },
  );

  const recordRefused = database.transaction(
    (run: RunIdentity, refusal: string, detail: string, at: string) => {
      const row = findRun.get(run);
      if (row?.outcome !== 'pending') {
        return;
      }
      markOutcome.run('refused', refusal, at, run);
      skipUndecided(detail, at, run);
    },
  );

  const endPairing = database.transaction((node: NodeIdentity, at: string) => {
    const unsettled = unsettledRuns.all(node);
    for (const { identity, outcome } of unsettled) {
      if (isAwaiting(outcome)) {
        markOutcome.run('withdrawn', null, at, identity);
        skipUndecided(pairingEndedDetail, at, identity);
      } else {
        statements.lose(identity, 'the pairing it was pushed under ended', at);
      }
    }
    markPairingEnded.run(at, node);
    return unsettled.map(({ identity }) => runIdentitySchema.parse(identity));
  });

  const readRun = (row: RunRow): RunRecord => {
    const accepted =
      row.accepted_log === null || row.accepted_sequence === null || row.accepted_digest === null
        ? undefined
        : {
            digest: row.accepted_digest,
            log: logIdentitySchema.parse(row.accepted_log),
            sequence: row.accepted_sequence,
          };
    return {
      accepted,
      endedAt: row.ended_at ?? undefined,
      log: logIdentitySchema.parse(row.log),
      node: nodeIdentitySchema.parse(row.node),
      operations: runOperations.all(row.identity).map(readOperation),
      outcome: row.outcome,
      recordedAt: row.recorded_at,
      refusal: row.refusal ?? undefined,
      run: runIdentitySchema.parse(row.identity),
      settledAt: row.settled_at ?? undefined,
    };
  };

  return {
    awaiting: (node) =>
      awaitingRuns
        .all(node)
        .flatMap((row) =>
          isAwaiting(row.outcome)
            ? [{ outcome: row.outcome, run: runIdentitySchema.parse(row.identity) }]
            : [],
        ),
    endPairing: (node, at) => {
      assertInstant('at', at);
      return endPairing.immediate(node, at);
    },
    get: (run) => {
      const row = findRun.get(run);
      return row === null ? undefined : readRun(row);
    },
    holdPendingAsUnanswered: (node, at) => {
      assertInstant('at', at);
      return pendingToUnanswered.run(at, node).changes;
    },
    inProgress: (node) => {
      const agent = agentRunInProgress.get(node);
      if (agent !== null) {
        return { carriedBy: 'agent', run: runIdentitySchema.parse(agent.identity) };
      }
      const hub = hubRunInProgress.get(node);
      return hub === null
        ? undefined
        : { carriedBy: 'hub', run: runIdentitySchema.parse(hub.identity) };
    },
    lastEnded: (node) => {
      const row = lastEndedRun.get(node);
      return row === null
        ? undefined
        : {
            endedAt: row.ended_at,
            lacking: row.lacking,
            run: runIdentitySchema.parse(row.identity),
          };
    },
    latest: (node, limit) =>
      latestRuns.all(node, limit).map((row) => ({
        counts: {
          completed: row.completed,
          failed: row.failed,
          other: row.other,
          skipped: row.skipped,
        },
        endedAt: row.ended_at ?? undefined,
        outcome: row.outcome,
        reason: row.reason ?? undefined,
        recordedAt: row.recorded_at,
        run: runIdentitySchema.parse(row.identity),
      })),
    list: (node) => nodeRuns.all(node).map(readRun),
    nodesWithPendingRun: () => pendingNodes.all().map((row) => nodeIdentitySchema.parse(row.node)),
    recordAccepted: (node, run, place, answerTo, at) => {
      assertInstant('at', at);
      return recordAccepted.immediate(node, run, place, answerTo, at);
    },
    recordPending: (node, run, log, operations, at, authorized, changes, procedure) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        recordPending(node, run, log, operations, at, authorized, changes, procedure);
      });
    },
    recordRefused: (run, refusal, detail, at) => {
      assertInstant('at', at);
      recordRefused.immediate(run, refusal, detail, at);
    },
    recordUnanswered: (run, at) => {
      assertInstant('at', at);
      database
        .transaction(() => {
          if (findRun.get(run)?.outcome === 'pending') {
            markOutcome.run('unanswered', null, at, run);
          }
        })
        .immediate();
    },
    recordWithdrawn: (node, run, place, at) => {
      assertInstant('at', at);
      return recordWithdrawn.immediate(node, run, place, at);
    },
    settleUnknown: (node, at) => {
      assertInstant('at', at);
      settleUnknown.run(at, node);
    },
    unknownOutcome: (node) => {
      const row = lastUnknown
        .all(node)
        .find(({ formula }) => mayStillRun({ formula, outcomeUnknown: true }));
      return row === undefined
        ? undefined
        : {
            endedAt: row.ended_at,
            operation: row.operation,
            run: runIdentitySchema.parse(row.identity),
          };
    },
  };
}

/** Folds one report's `run` and `operation` entries into the run records, as the report records them. */
export type ReportFold = {
  /**
   * Whether `entry` is a fork: other content at a place an answer named, or the acceptance of a run
   * the Hub never pushed to the Node, holds as refused or withdrawn, or holds as accepted at another
   * place. A run whose pairing ended is none: the Hub settled it with no word from the Agent, whose
   * log, on the same machine, can hold what it accepted. The report records nothing from a fork on. Changes nothing.
   */
  isFork: (entry: ReportEntry) => boolean;
  /** Folds `entry`, which is not a fork and which the Hub records now, into its run's record. */
  fold: (entry: ReportEntry) => void;
};

export type RunFolder = {
  /** A fold over the entries `node` reports under `log`, recorded at the Hub's time `at`. */
  report: (node: NodeIdentity, log: string, at: string) => ReportFold;
  /** Whether an answer named `sequence` of `log` with a digest other than `digest`. */
  conflictsWithAnswer: (
    node: NodeIdentity,
    log: string,
    sequence: number,
    digest: string,
  ) => boolean;
  /** Ends every accepted run of `node` whose log is not the Node's current one, as lost. */
  loseLeftRuns: (node: NodeIdentity, at: string) => void;
};

/**
 * The folder over `database`. It runs inside the caller's transaction, which records the entries:
 * its writes stand or fall with the report's. `serve` makes one at its start, and what the folder
 * infers from entries that arrive together holds only for runs recorded since.
 */
export function runFolder(database: Database): RunFolder {
  const statements = runStatements(database);
  const { findRun, markAccepted, markEnded, markOutcome, skipUndecided } = statements;
  // The last run recorded before this Hub started. The Hub may have held entries of such a run that
  // a restored copy lacks, and nothing in an unheld copy shows that it was restored.
  const lastEarlier =
    database.query<{ last: number | null }, []>('SELECT MAX(recorded) AS last FROM run').get()
      ?.last ?? 0;
  const otherAnswer = database.query<{ found: number }, [string, string, number, string]>(
    `SELECT 1 AS found FROM answered_place
     WHERE node = ? AND log = ? AND sequence = ? AND digest <> ? LIMIT 1`,
  );
  const findOperation = database.query<
    { status: OperationStatus; formula: string },
    [string, string]
  >('SELECT status, formula FROM run_operation WHERE run = ? AND operation = ?');
  // A completed move of a step's kept check carries the Node's latest drift, and its lost
  // coverage, for the step over to its new name, as the Agent carries its kept check.
  const rekeyDrift = database.query<never, [string, string, string]>(
    'UPDATE OR REPLACE node_drift_thing SET thing = ? WHERE node = ? AND thing = ?',
  );
  const rekeyRetired = database.query<never, [string, string, string]>(
    'UPDATE OR REPLACE node_retired_thing SET thing = ? WHERE node = ? AND thing = ?',
  );
  const markWorking = database.query(
    `UPDATE run_operation
     SET status = 'working', detail = NULL, status_at = ?, status_occurred_at = ?
     WHERE run = ? AND operation = ?`,
  );
  const markEndedStatus = database.query(
    `UPDATE run_operation
     SET status = ?, detail = ?, reason=?, outcome_unknown = ?, never_ran = ?,
       apply_started = ?, status_at = ?, status_occurred_at = ?
     WHERE run = ? AND operation = ?`,
  );

  const conflictsWithAnswer = (node: NodeIdentity, log: string, sequence: number, digest: string) =>
    otherAnswer.get(node, log, sequence, digest) !== null;

  function report(node: NodeIdentity, log: string, at: string): ReportFold {
    // The operations whose `working` entry the Hub first holds in this report.
    const workingHere = new Set<string>();

    // The run an entry may change: one the Hub pushed to this Node and holds as accepted under
    // the report's log.
    const acceptedRunOf = (run: string): RunRow | undefined => {
      const row = findRun.get(run);
      return row !== null &&
        row.node === node &&
        row.outcome === 'accepted' &&
        row.accepted_log === log
        ? row
        : undefined;
    };

    const isFork = (entry: ReportEntry): boolean => {
      if (conflictsWithAnswer(node, log, entry.sequence, entry.digest)) {
        return true;
      }
      if (entry.kind !== 'run') {
        return false;
      }
      const payload = runPayloadSchema.parse(entry.payload);
      if (payload.event !== 'accepted') {
        return false;
      }
      const row = findRun.get(payload.run);
      if (row === null || row.node !== node) {
        return true;
      }
      if (isAwaiting(row.outcome) || row.pairing_ended_at !== null) {
        return false;
      }
      const place = {
        digest: entry.digest,
        log: logIdentitySchema.parse(log),
        sequence: entry.sequence,
      };
      return !(row.outcome === 'accepted' && samePlace(row, place));
    };

    const foldRun = (entry: ReportEntry): void => {
      const payload = runPayloadSchema.parse(entry.payload);
      const row = findRun.get(payload.run);
      if (row === null || row.node !== node) {
        return;
      }
      if (payload.event === 'accepted') {
        if (isAwaiting(row.outcome)) {
          markAccepted.run('accepted', log, entry.sequence, entry.digest, at, null, payload.run);
        }
        return;
      }
      if (payload.event === 'network') {
        if (acceptedRunOf(payload.run)?.ended_at === null) {
          recordBarrier(database, node, payload, at);
        }
        return;
      }
      if (payload.event === 'withdrawn') {
        // The Agent logged the withdrawal before it answered, which may never arrive.
        if (row.outcome === 'unanswered') {
          markOutcome.run('withdrawn', null, at, payload.run);
          skipUndecided(log === row.log ? neverAcceptedDetail : logChangedDetail, at, payload.run);
        }
        return;
      }
      if (acceptedRunOf(payload.run)?.ended_at === null) {
        markEnded.run(at, payload.run);
      }
    };

    const foldOperation = (entry: ReportEntry): void => {
      const payload = operationPayloadSchema.parse(entry.payload);
      const run = acceptedRunOf(payload.run);
      if (run === undefined) {
        return;
      }
      const recorded = findOperation.get(payload.run, payload.operation);
      if (recorded === null) {
        return;
      }
      if (payload.status === 'working') {
        workingHere.add(operationKey(payload.run, payload.operation));
        markWorking.run(at, entry.occurredAt, payload.run, payload.operation);
        recordOperationActivity(database, node, log, entry, at, payload);
        return;
      }
      settleBarrier(database, node, payload, at);
      const interrupted = payload.status === 'failed' && payload.interrupted === true;
      // An interrupted operation whose `working` entry arrives in the same report never had the
      // Hub's leave to start, since the Agent waits for an answer that shows the Hub holds it. For a
      // run from before this Hub started, an earlier Hub may have given that leave.
      const neverRan =
        interrupted &&
        run.recorded > lastEarlier &&
        workingHere.has(operationKey(payload.run, payload.operation));
      recordOperationActivity(database, node, log, entry, at, payload, neverRan);
      markEndedStatus.run(
        payload.status,
        payload.detail,
        'reason' in payload ? (payload.reason ?? null) : null,
        interrupted && !neverRan ? 1 : 0,
        neverRan ? 1 : 0,
        payload.status !== 'skipped' && payload.applyStarted === true ? 1 : 0,
        at,
        entry.occurredAt,
        payload.run,
        payload.operation,
      );
      // The last down that a stopped rollback waited for ends its attempt.
      const procedure =
        payload.status === 'completed' && recorded.formula === procedureDown.name
          ? procedureOf(database, payload.run)
          : undefined;
      if (procedure !== undefined) {
        forgetRolledBackInputs(database, procedure);
      }
      const move =
        payload.status === 'completed' && recorded.formula === scriptMove.name
          ? scriptMoveNames(payload.operation)
          : undefined;
      if (move !== undefined) {
        const [from, to] = [scriptThing(move.from), scriptThing(move.to)];
        rekeyDrift.run(to, node, from);
        rekeyRetired.run(to, node, from);
      }
    };

    return {
      fold: (entry) => {
        if (entry.kind === 'run') {
          foldRun(entry);
        } else if (entry.kind === 'operation') {
          foldOperation(entry);
        }
      },
      isFork,
    };
  }

  return { conflictsWithAnswer, loseLeftRuns: statements.loseLeftRuns, report };
}
