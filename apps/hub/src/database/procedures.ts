import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema, runIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { redactValue } from '@handspike/engine/capture/redact.js';
import type { FailureChoice } from '@handspike/engine/fleet/procedures.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { z } from 'zod';

import { needRaise, recordRaising } from '../store/state.js';
import { hubStore } from '../store/store.js';
import {
  attemptInputsEntry,
  attemptToContinue,
  forgetRolledBackInputs,
  latestAttempt,
  procedureRunIdentitySchema,
  recordedMachines,
} from './attempts.js';
import type { ProcedureRunIdentity, RecordedMachine } from './attempts.js';

export { procedureRunIdentitySchema } from './attempts.js';
export type { ProcedureRunIdentity } from './attempts.js';

// The Hub's record of each procedure run: its stages, the Nodes of each and how far it got. The
// serving Hub writes each advance here before it acts on it, so that after a restart it knows what
// it may already have sent. A stage's work on a Node is a run in the `run` table, which names the
// procedure run and the stage from the transaction that records it pending. A rollback is a row beside
// the runs of its attempt, whose stages stand in the order they roll back. Every advance but the wait
// for a stage's Nodes raises the trust count, so that a copy of the database from before it is held.

export const newProcedureRunIdentity = (): ProcedureRunIdentity =>
  procedureRunIdentitySchema.parse(crypto.randomUUID());

// The digest identifies the step as its Node was to receive it, so the Hub can say which one changed.
const namedWork = z.object({ action: z.boolean(), digest: z.string(), name: z.string() });
// `down` identifies the down that a rollback would run for the step, when it declares one.
const recordedSteps = z.array(namedWork.extend({ down: z.string().exactOptional() }));
export type RecordedStep = z.infer<typeof recordedSteps>[number];

const unknownOutcome = z.enum(['apply', 'down']).exactOptional();
// The digest identifies the down as its Node was to receive it, with the checks that run for it.
const recordedDowns = z.array(namedWork.extend({ unknown: unknownOutcome }));
/** A down that a rollback runs, named by its step. */
export type RecordedDown = z.infer<typeof recordedDowns>[number];

// Why a rollback leaves a step in place: it declares no down, or the folder no longer declares it
// under its stage and name, or no longer declares its Node, or the Node is a new machine since. A
// rollout stage's release has no step.
const whyLeft = z.enum(['no-down', 'step-undeclared', 'node-undeclared', 'new-machine']);
// `action` is absent when the folder no longer declares the step, so nothing tells.
const leftStep = z.object({
  action: z.boolean().exactOptional(),
  name: z.string(),
  why: whyLeft,
});
const leftRelease = z.object({ why: z.literal('released') });
const recordedLeft = z.array(z.union([leftStep, leftRelease]));
export type RecordedLeft = z.infer<typeof recordedLeft>[number];

// A step that earlier runs left in place, as the approval of a run has it: the digest of its down, or
// null for one that a rollback would leave, with why. `unknown` is what the plan marked on the down.
const recordedEarlier = z.array(
  z.object({
    action: z.boolean().exactOptional(),
    down: z.string().nullable(),
    node: nodeIdentitySchema,
    stage: z.string(),
    step: z.string(),
    unknown: unknownOutcome,
    why: whyLeft.exactOptional(),
  }),
);
export type RecordedEarlier = z.infer<typeof recordedEarlier>[number];

export type ProcedureRunState = 'running' | 'completed' | 'stopped';
/**
 * How far a stage got. `waiting`: the Hub compares it with the folder and waits for its Nodes, and
 * has sent none of it. `running`: the Hub may have sent it to any of its Nodes.
 */
export type StageState = 'pending' | 'waiting' | 'running' | 'completed' | 'stopped';

// One declaration a rollout stage lists for a Node, as the approval has it: the digest of its text, or
// null for one the Node is not to have.
const recordedListed = z.array(
  z.object({ name: z.string(), text: z.string().nullable(), thing: z.string() }),
);
export type RecordedListed = z.infer<typeof recordedListed>[number];

// What the Hub found when it planned the stage's part for a Node: whether it has anything to send, and
// what keeps the Node from coming to match its list.
const partProblem = z.object({ detail: z.string(), name: z.string().optional() });
const recordedPart = z.object({ problems: z.array(partProblem), sends: z.boolean() });
export type RecordedPart = z.infer<typeof recordedPart>;

/** Why a last stage finished without a Node: it is behind and catches up, or is no Node yet. */
export type Missed = 'behind' | 'unpaired';

type StageNode = {
  readonly node: NodeIdentity;
  readonly steps: readonly RecordedStep[];
  /** What a rollout stage lists for the Node. */
  readonly listed?: readonly RecordedListed[];
};

/** A procedure run as the Hub records it, before anything of it runs. */
export type NewProcedureRun = {
  readonly identity: ProcedureRunIdentity;
  readonly procedure: string;
  readonly digest: string;
  /** The stage the operator named to start from, or `undefined` for the whole procedure. */
  readonly from: string | undefined;
  /** The true values, which the record holds only redacted, and encrypted in the store. */
  readonly inputs: Readonly<Record<string, string>>;
  /** What a failed step of the run does. */
  readonly onFailure: FailureChoice;
  /** Whether the operator chose that for this run, so that the procedure's file does not say it. */
  readonly onFailureGiven?: boolean;
  /** What earlier runs of the attempt left in place, as the approval has it. */
  readonly earlier?: readonly RecordedEarlier[];
  /** What the operator said of the Nodes paired again since earlier runs of the attempt. */
  readonly machines?: readonly RecordedMachine[];
  /** Every stage of the procedure in the order written, those the run skips included. */
  readonly order?: readonly string[];
  /** The stages the run covers, in order. */
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: readonly StageNode[];
    /** Whether it rolls out declarations. */
    readonly rollout?: boolean;
  }[];
};

export type ProcedureRunRecord = {
  readonly identity: ProcedureRunIdentity;
  /** The first run of the attempt it belongs to, which can be itself. */
  readonly attempt: ProcedureRunIdentity;
  readonly procedure: string;
  readonly digest: string;
  readonly from: string | undefined;
  /** The input values, redacted. */
  readonly inputs: Readonly<Record<string, string>>;
  /** What a failed step does; `undefined` for a run recorded before the Hub recorded it. */
  readonly onFailure: FailureChoice | undefined;
  readonly onFailureGiven: boolean;
  readonly earlier: readonly RecordedEarlier[];
  readonly machines: readonly RecordedMachine[];
  /** Every stage of the procedure, as the approval has it; empty when the Hub did not record it. */
  readonly order: readonly string[];
  readonly state: ProcedureRunState;
  /** Why it stopped, for the operator. */
  readonly reason: string | undefined;
  readonly startedAt: string;
  readonly endedAt: string | undefined;
  readonly stages: readonly {
    readonly name: string;
    readonly state: StageState;
    readonly rollout?: true;
    readonly nodes: readonly (StageNode & {
      /** Set once the Node's part of a rollout stage is planned. */
      readonly part?: RecordedPart;
      readonly missed?: Missed;
      /** The last run that sent the stage to the Node. */
      readonly run: RunIdentity | undefined;
    })[];
  }[];
};

type StageRecord = ProcedureRunRecord['stages'][number];

type RollbackNode = {
  readonly node: NodeIdentity;
  /** The downs to run on the Node, in the order they run. */
  readonly downs: readonly RecordedDown[];
  /** What the rollback leaves in place on the Node. */
  readonly left: readonly RecordedLeft[];
};

/** A rollback as the Hub records it, before any of it runs. */
export type NewRollback = {
  readonly identity: ProcedureRunIdentity;
  /** The attempt it rolls back. */
  readonly attempt: ProcedureRunIdentity;
  /** The approval it runs under: its own, or that of the run whose step failed. */
  readonly digest: string;
  /** What the operator said of the Nodes paired again since the attempt worked on them. */
  readonly machines?: readonly RecordedMachine[];
  /** The stages in the order they roll back. */
  readonly stages: readonly {
    readonly name: string;
    /** Whether it is a rollout stage, which the rollback passes over. */
    readonly rollout?: boolean;
    readonly nodes: readonly RollbackNode[];
  }[];
};

export type RollbackRecord = Pick<
  ProcedureRunRecord,
  | 'attempt'
  | 'digest'
  | 'endedAt'
  | 'identity'
  | 'inputs'
  | 'procedure'
  | 'reason'
  | 'startedAt'
  | 'state'
> & {
  readonly stages: readonly (Pick<StageRecord, 'name' | 'rollout' | 'state'> & {
    readonly nodes: readonly (RollbackNode & {
      /** The last run that sent the Node its downs of the stage. */
      readonly run: RunIdentity | undefined;
    })[];
  })[];
};

/** The stage of a procedure run whose work on a Node a run is. */
export type ProcedureStageRef = { readonly run: ProcedureRunIdentity; readonly stage: number };

export type ProcedureStore = {
  /**
   * Records a run about to start, in the attempt it continues or as the first of a new one. Its true
   * input values are sealed in the Hub's store in place of the attempt's earlier ones, and those of
   * an attempt that a new one follows are deleted.
   */
  record: (run: NewProcedureRun, at: string) => void;
  /** Records a rollback about to start, with the input values of its attempt's latest run. */
  recordRollback: (rollback: NewRollback, at: string) => void;
  /** The run `run`; `undefined` for a rollback, which `getRollback` reads. */
  get: (run: ProcedureRunIdentity) => ProcedureRunRecord | undefined;
  getRollback: (rollback: ProcedureRunIdentity) => RollbackRecord | undefined;
  /** The latest rollback of the procedure `name`, when no run started since. */
  latestRollback: (name: string) => RollbackRecord | undefined;
  /** The rollback that a failed step of the run `run` started, under the approval of that run. */
  rollbackUnder: (run: ProcedureRunIdentity) => RollbackRecord | undefined;
  /** The run whose approval covers `rollback`; `undefined` for a rollback with one of its own. */
  approvedBy: (rollback: ProcedureRunIdentity) => ProcedureRunRecord | undefined;
  /** The latest run of the procedure `name`. */
  latest: (name: string) => ProcedureRunRecord | undefined;
  /** The latest run of each procedure that has run, by the procedure's name. */
  list: () => readonly ProcedureRunRecord[];
  /** What of the procedure `name` is still going, if anything is. */
  going: (name: string) => 'run' | 'rollback' | undefined;
  /** The runs and rollbacks still going, oldest first. */
  running: () => readonly ProcedureRunIdentity[];
  /**
   * The true input values of the latest run in the attempt of `run`, a run or a rollback, or
   * `undefined` once the store no longer has them. A run that took none needs nothing of the store.
   */
  sealedInputs: (run: ProcedureRunIdentity) => ReadonlyMap<string, string> | undefined;
  /** Records how far a stage of a run still going got. One that is over keeps its stages as they are. */
  advance: (
    run: ProcedureRunIdentity,
    stage: number,
    state: 'waiting' | 'running' | 'completed',
  ) => void;
  /** Records the part of a rollout stage planned for `node`, before any of it is sent. */
  planned: (
    run: ProcedureRunIdentity,
    stage: number,
    node: NodeIdentity,
    part: RecordedPart,
  ) => void;
  /** Records that a last stage goes on without `node`. */
  miss: (run: ProcedureRunIdentity, stage: number, node: NodeIdentity, missed: Missed) => void;
  complete: (run: ProcedureRunIdentity, at: string) => void;
  /**
   * Stops a run or a rollback still going at the stage it reached, for `reason`, and gives up on what
   * it sent that has not ended, so that no Node starts another step of it.
   */
  stop: (run: ProcedureRunIdentity, reason: string, at: string) => void;
  /**
   * Stops the run `run` for `reason` and records the rollback it starts, in one transaction, so that
   * whoever finds the run stopped also finds the rollback. Records neither when the run is over.
   */
  stopAndRollBack: (
    run: ProcedureRunIdentity,
    reason: string,
    rollback: NewRollback,
    at: string,
  ) => void;
  /**
   * The procedure with a run still going that has `node` in a stage or would roll it back, or with a
   * rollback still going that has a down for it.
   */
  busy: (node: NodeIdentity) => string | undefined;
  /** Every run or rollback still going that `busy` would name the procedure of, oldest first. */
  runningOn: (node: NodeIdentity) => readonly ProcedureRunIdentity[];
  /** A run some procedure sent `node` whose end the Hub does not hold yet. */
  unsettled: (node: NodeIdentity) => RunIdentity | undefined;
  /**
   * Gives up on a run whose Node went away: from then on every answer to the Node's reports tells
   * its Agent to start no further step of it. Answers false, and changes nothing, when the run is
   * settled or the Hub has heard a report from the Node since `heardAt`, the last one the caller saw.
   */
  giveUp: (run: RunIdentity, heardAt: string | undefined, at: string) => boolean;
  givenUp: (run: RunIdentity) => boolean;
};

/** A run whose end the Hub does not hold: SQL over the `run` table. */
const unsettledRun = `(outcome IN ('pending', 'unanswered')
  OR (outcome = 'accepted' AND ended_at IS NULL))`;

/** Reads the runs the Hub gave up on that the Node has yet to end, for the answer to its report. */
export function runsToEnd(database: Database): (node: NodeIdentity) => RunIdentity[] {
  const find = database.query<{ identity: string }, [string]>(
    `SELECT identity FROM run
     WHERE node = ? AND given_up_at IS NOT NULL AND ${unsettledRun} ORDER BY recorded`,
  );
  return (node) => find.all(node).map((row) => runIdentitySchema.parse(row.identity));
}

const stageOrder = z.array(z.string());
const inputValues = z.record(z.string(), z.string());

type ProcedureRow = {
  identity: string;
  kind: 'run' | 'rollback';
  attempt: string;
  procedure: string;
  digest: string;
  from_stage: string | null;
  inputs: string;
  on_failure: FailureChoice | null;
  on_failure_given: number;
  earlier: string;
  machines: string;
  stage_order: string;
  state: ProcedureRunState;
  reason: string | null;
  started_at: string;
  ended_at: string | null;
};
type StageRow = { stage: number; name: string; state: StageState; work: 'rollout' | 'steps' };
type NodeRow = {
  stage: number;
  node: string;
  steps: string;
  listed: string;
  left_in_place: string;
  part: string | null;
  missed: Missed | null;
  run: string | null;
};

export function procedureStore(database: Database): ProcedureStore {
  const sealed = hubStore(database);
  const insertRun = database.query(
    `INSERT INTO procedure_run (identity, recorded, procedure, digest, from_stage, inputs, state, started_at,
       attempt, on_failure, on_failure_given, earlier, stage_order, machines)
     VALUES (?, (SELECT COALESCE(MAX(recorded), 0) + 1 FROM procedure_run), ?, ?, ?, ?, 'running', ?,
       ?, ?, ?, ?, ?, ?)`,
  );
  const insertRollback = database.query(
    `INSERT INTO procedure_run (identity, recorded, kind, attempt, procedure, digest, inputs, state, started_at,
       machines)
     SELECT ?1, (SELECT MAX(recorded) + 1 FROM procedure_run), 'rollback', attempt, procedure, ?2,
       inputs, 'running', ?3, ?5
     FROM procedure_run WHERE attempt = ?4 AND kind = 'run' ORDER BY recorded DESC LIMIT 1`,
  );
  const insertStage = database.query(
    `INSERT INTO procedure_stage (procedure_run, stage, name, state, work)
     VALUES (?, ?, ?, 'pending', ?)`,
  );
  const insertNode = database.query(
    `INSERT INTO procedure_stage_node (procedure_run, stage, node, steps, listed, left_in_place)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const find = database.query<ProcedureRow, [string]>(
    'SELECT * FROM procedure_run WHERE identity = ?',
  );
  const findLatest = database.query<ProcedureRow, [string]>(
    "SELECT * FROM procedure_run WHERE procedure = ? AND kind = 'run' ORDER BY recorded DESC LIMIT 1",
  );
  const findLatestOfAny = database.query<ProcedureRow, [string]>(
    'SELECT * FROM procedure_run WHERE procedure = ? ORDER BY recorded DESC LIMIT 1',
  );
  // A rollback under the approval of a run carries the digest of that run, the latest one before it.
  const underApproval = `FROM procedure_run AS run JOIN procedure_run AS back
     ON back.attempt = run.attempt AND back.digest = run.digest AND back.recorded > run.recorded
     WHERE run.kind = 'run' AND back.kind = 'rollback' AND NOT EXISTS (
       SELECT 1 FROM procedure_run AS later WHERE later.attempt = run.attempt AND later.kind = 'run'
         AND later.recorded > run.recorded AND later.recorded < back.recorded)`;
  const findRollbackUnder = database.query<ProcedureRow, [string]>(
    `SELECT back.* ${underApproval} AND run.identity = ? ORDER BY back.recorded LIMIT 1`,
  );
  const findApproval = database.query<ProcedureRow, [string]>(
    `SELECT run.* ${underApproval} AND back.identity = ?`,
  );
  const listLatest = database.query<ProcedureRow, []>(
    `SELECT * FROM procedure_run WHERE recorded IN
       (SELECT MAX(recorded) FROM procedure_run WHERE kind = 'run' GROUP BY procedure)
     ORDER BY procedure`,
  );
  const listRunning = database.query<{ identity: string }, []>(
    "SELECT identity FROM procedure_run WHERE state = 'running' ORDER BY recorded",
  );
  const findGoing = database.query<Pick<ProcedureRow, 'kind'>, [string]>(
    "SELECT kind FROM procedure_run WHERE procedure = ? AND state = 'running' LIMIT 1",
  );
  const stagesOf = database.query<StageRow, [string]>(
    'SELECT stage, name, state, work FROM procedure_stage WHERE procedure_run = ? ORDER BY stage',
  );
  const nodesOf = database.query<NodeRow, [string]>(
    `SELECT stage, node, steps, listed, left_in_place, part, missed,
       (SELECT identity FROM run
        WHERE run.procedure_run = each.procedure_run AND run.procedure_stage = each.stage
          AND run.node = each.node
        ORDER BY recorded DESC LIMIT 1) AS run
     FROM procedure_stage_node AS each WHERE procedure_run = ? ORDER BY stage, node`,
  );
  // A run or a rollback can be stopped from outside while the Hub works on a stage of it.
  const setStage = database.query(
    `UPDATE procedure_stage SET state = ?1 WHERE procedure_run = ?2 AND stage = ?3
       AND (SELECT state FROM procedure_run WHERE identity = ?2) = 'running'`,
  );
  const setPart = database.query(
    'UPDATE procedure_stage_node SET part = ? WHERE procedure_run = ? AND stage = ? AND node = ?',
  );
  const setMissed = database.query(
    'UPDATE procedure_stage_node SET missed = ? WHERE procedure_run = ? AND stage = ? AND node = ?',
  );
  const stopStage = database.query(
    `UPDATE procedure_stage SET state = 'stopped' WHERE procedure_run = ?1 AND stage =
       (SELECT MIN(stage) FROM procedure_stage WHERE procedure_run = ?1 AND state <> 'completed')`,
  );
  const endRun = database.query(
    `UPDATE procedure_run SET state = ?, reason = ?, ended_at = ?
     WHERE identity = ? AND state = 'running'`,
  );
  const findBusy = database.query<{ identity: string; procedure: string }, [string]>(
    `SELECT DISTINCT identity, procedure FROM procedure_run
     JOIN procedure_stage_node AS each ON each.procedure_run = procedure_run.identity
     WHERE state = 'running' AND (
       (node = ?1 AND (kind = 'run' OR json_array_length(steps) > 0))
       OR (on_failure = 'rollback' AND EXISTS (
         SELECT 1 FROM json_each(earlier) AS work
         WHERE work.value ->> 'node' = ?1 AND work.value ->> 'down' IS NOT NULL)))
     ORDER BY recorded`,
  );
  const findUnsettled = database.query<{ identity: string }, [string]>(
    `SELECT identity FROM run WHERE node = ? AND procedure_run IS NOT NULL AND ${unsettledRun}
     ORDER BY recorded LIMIT 1`,
  );
  const markGivenUp = database.query(
    `UPDATE run SET given_up_at = ?1 WHERE identity = ?2 AND given_up_at IS NULL AND ${unsettledRun}
       AND (SELECT heard_at FROM node_report WHERE node = run.node) IS ?3`,
  );
  const giveUpSent = database.query(
    `UPDATE run SET given_up_at = ?1
     WHERE procedure_run = ?2 AND given_up_at IS NULL AND ${unsettledRun}`,
  );
  const findGivenUp = database.query<{ given_up_at: string | null }, [string]>(
    'SELECT given_up_at FROM run WHERE identity = ?',
  );

  const readNode = (row: NodeRow, rollout: boolean): StageRecord['nodes'][number] => ({
    ...(rollout && { listed: recordedListed.parse(JSON.parse(row.listed)) }),
    ...(row.missed !== null && { missed: row.missed }),
    ...(row.part !== null && { part: recordedPart.parse(JSON.parse(row.part)) }),
    node: nodeIdentitySchema.parse(row.node),
    run: row.run === null ? undefined : runIdentitySchema.parse(row.run),
    steps: recordedSteps.parse(JSON.parse(row.steps)),
  });
  const readStage = ({ name, state, work }: StageRow, nodes: readonly NodeRow[]): StageRecord => {
    const rollout = work === 'rollout';
    return {
      ...(rollout && { rollout }),
      name,
      nodes: nodes.map((node) => readNode(node, rollout)),
      state,
    };
  };
  const stagesWithNodes = <Read>(
    run: string,
    readOne: (stage: StageRow, nodes: readonly NodeRow[]) => Read,
  ): Read[] => {
    const nodes = Map.groupBy(nodesOf.all(run), ({ stage }) => stage);
    return stagesOf.all(run).map((stage) => readOne(stage, nodes.get(stage.stage) ?? []));
  };
  const readHead = (row: ProcedureRow) => ({
    attempt: procedureRunIdentitySchema.parse(row.attempt),
    digest: row.digest,
    endedAt: row.ended_at ?? undefined,
    identity: procedureRunIdentitySchema.parse(row.identity),
    inputs: inputValues.parse(JSON.parse(row.inputs)),
    procedure: row.procedure,
    reason: row.reason ?? undefined,
    startedAt: row.started_at,
    state: row.state,
  });
  const read = (row: ProcedureRow): ProcedureRunRecord => ({
    ...readHead(row),
    earlier: recordedEarlier.parse(JSON.parse(row.earlier)),
    from: row.from_stage ?? undefined,
    machines: recordedMachines.parse(JSON.parse(row.machines)),
    onFailure: row.on_failure ?? undefined,
    onFailureGiven: row.on_failure_given === 1,
    order: stageOrder.parse(JSON.parse(row.stage_order)),
    stages: stagesWithNodes(row.identity, readStage),
  });
  const readRollback = (row: ProcedureRow): RollbackRecord => ({
    ...readHead(row),
    stages: stagesWithNodes(row.identity, ({ name, state, work }, nodes) => ({
      ...(work === 'rollout' && { rollout: true as const }),
      name,
      nodes: nodes.map((node) => ({
        downs: recordedDowns.parse(JSON.parse(node.steps)),
        left: recordedLeft.parse(JSON.parse(node.left_in_place)),
        node: nodeIdentitySchema.parse(node.node),
        run: node.run === null ? undefined : runIdentitySchema.parse(node.run),
      })),
      state,
    })),
  });

  const record = (run: NewProcedureRun, at: string) => {
    needRaise(database);
    const { digest, earlier = [], from, identity, inputs, procedure, stages } = run;
    const { machines = [], onFailure, onFailureGiven = false, order = [] } = run;
    const before = latestAttempt(database, procedure);
    const attempt = attemptToContinue(database, procedure) ?? identity;
    if (before !== undefined && before !== attempt) {
      sealed.remove(attemptInputsEntry(before));
    }
    insertRun.run(
      identity,
      procedure,
      digest,
      from ?? null,
      canonicalJson(redactValue(inputs)),
      at,
      attempt,
      onFailure,
      onFailureGiven ? 1 : 0,
      canonicalJson(recordedEarlier.parse(earlier)),
      canonicalJson(stageOrder.parse(order)),
      canonicalJson(recordedMachines.parse(machines)),
    );
    for (const [stage, { name, nodes, rollout }] of stages.entries()) {
      insertStage.run(identity, stage, name, rollout === true ? 'rollout' : 'steps');
      for (const { listed = [], node, steps } of nodes) {
        insertNode.run(
          identity,
          stage,
          node,
          canonicalJson(recordedSteps.parse(steps)),
          canonicalJson(recordedListed.parse(listed)),
          '[]',
        );
      }
    }
    sealed.put(attemptInputsEntry(attempt), canonicalJson(inputs));
  };
  const recordRollback = (rollback: NewRollback, at: string) => {
    needRaise(database);
    const { attempt, digest, identity, machines = [], stages } = rollback;
    const said = canonicalJson(recordedMachines.parse(machines));
    if (insertRollback.run(identity, digest, at, attempt, said).changes === 0) {
      throw new Error(`The Hub holds no run of the attempt ${attempt}.`);
    }
    for (const [stage, { name, nodes, rollout }] of stages.entries()) {
      insertStage.run(identity, stage, name, rollout === true ? 'rollout' : 'steps');
      for (const { downs, left, node } of nodes) {
        insertNode.run(
          identity,
          stage,
          node,
          canonicalJson(recordedDowns.parse(downs)),
          '[]',
          canonicalJson(recordedLeft.parse(left)),
        );
      }
    }
  };
  const end = (
    run: ProcedureRunIdentity,
    state: 'completed' | 'stopped',
    reason: string | null,
    at: string,
  ) => {
    if (endRun.run(state, reason, at, run).changes === 0) {
      return false;
    }
    needRaise(database);
    if (state === 'stopped') {
      stopStage.run(run);
    }
    // A rollback that ends can end its attempt. A run never does: a rollback may still follow it.
    forgetRolledBackInputs(database, find.get(run)!.procedure);
    return true;
  };
  const one = (row: ProcedureRow | null) => (row?.kind === 'run' ? read(row) : undefined);
  const oneRollback = (row: ProcedureRow | null) =>
    row?.kind === 'rollback' ? readRollback(row) : undefined;

  return {
    advance: (run, stage, state) => {
      recordRaising(database, () => {
        // A stage that waits has sent nothing yet.
        if (state !== 'waiting') {
          needRaise(database);
        }
        setStage.run(state, run, stage);
      });
    },
    approvedBy: (rollback) => one(findApproval.get(rollback)),
    busy: (node) => findBusy.get(node)?.procedure,
    complete: (run, at) => {
      assertInstant('at', at);
      recordRaising(database, () => end(run, 'completed', null, at));
    },
    get: (run) => one(find.get(run)),
    getRollback: (rollback) => oneRollback(find.get(rollback)),
    giveUp: (run, heardAt, at) => {
      assertInstant('at', at);
      return markGivenUp.run(at, run, heardAt ?? null).changes > 0;
    },
    givenUp: (run) => typeof findGivenUp.get(run)?.given_up_at === 'string',
    going: (name) => findGoing.get(name)?.kind,
    latest: (name) => one(findLatest.get(name)),
    latestRollback: (name) => oneRollback(findLatestOfAny.get(name)),
    list: () => listLatest.all().map(read),
    miss: (run, stage, node, missed) => {
      setMissed.run(missed, run, stage, node);
    },
    planned: (run, stage, node, part) => {
      setPart.run(canonicalJson(recordedPart.parse(part)), run, stage, node);
    },
    record: (run, at) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        record(run, at);
      });
    },
    recordRollback: (rollback, at) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        recordRollback(rollback, at);
      });
    },
    rollbackUnder: (run) => oneRollback(findRollbackUnder.get(run)),
    running: () =>
      listRunning.all().map(({ identity }) => procedureRunIdentitySchema.parse(identity)),
    runningOn: (node) =>
      findBusy.all(node).map(({ identity }) => procedureRunIdentitySchema.parse(identity)),
    sealedInputs: (run) => {
      const row = find.get(run);
      if (row === null) {
        return undefined;
      }
      const none = Object.keys(readHead(row).inputs).length === 0;
      const text = none ? '{}' : sealed.get(attemptInputsEntry(row.attempt));
      if (text === undefined) {
        return undefined;
      }
      const values = inputValues.parse(JSON.parse(text));
      return new Map(Object.entries(values));
    },
    stop: (run, reason, at) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        if (end(run, 'stopped', reason, at)) {
          giveUpSent.run(at, run);
        }
      });
    },
    stopAndRollBack: (run, reason, rollback, at) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        if (end(run, 'stopped', reason, at)) {
          recordRollback(rollback, at);
        }
      });
    },
    unsettled: (node) => {
      const row = findUnsettled.get(node);
      return row === null ? undefined : runIdentitySchema.parse(row.identity);
    },
  };
}
