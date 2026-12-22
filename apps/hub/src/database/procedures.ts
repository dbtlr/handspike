import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema, runIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import { redactValue } from '@handspike/engine/capture/redact.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { z } from 'zod';

import { hubStore } from '../store/store.js';

// The Hub's record of each procedure run: its stages, the Nodes of each and how far it got. The
// serving Hub writes each advance here before it acts on it, so that after a restart it knows what
// it may already have sent. A stage's work on a Node is a run in the `run` table, which names the
// procedure run and the stage from the transaction that records it pending.

/** The random name the Hub gives one start of a procedure, a UUID as every such identity is. */
export const procedureRunIdentitySchema = z.uuid().brand<'ProcedureRunIdentity'>();
export type ProcedureRunIdentity = z.infer<typeof procedureRunIdentitySchema>;
export const newProcedureRunIdentity = (): ProcedureRunIdentity =>
  procedureRunIdentitySchema.parse(crypto.randomUUID());

// The digest identifies the step as its Node was to receive it, so the Hub can say which one changed.
const recordedSteps = z.array(
  z.object({ action: z.boolean(), digest: z.string(), name: z.string() }),
);
export type RecordedStep = z.infer<typeof recordedSteps>[number];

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
  readonly procedure: string;
  readonly digest: string;
  readonly from: string | undefined;
  /** The input values, redacted. */
  readonly inputs: Readonly<Record<string, string>>;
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

/** The stage of a procedure run whose work on a Node a run is. */
export type ProcedureStageRef = { readonly run: ProcedureRunIdentity; readonly stage: number };

export type ProcedureStore = {
  /** Records a run about to start, with its true input values sealed in the Hub's store. */
  record: (run: NewProcedureRun, at: string) => void;
  get: (run: ProcedureRunIdentity) => ProcedureRunRecord | undefined;
  /** The latest run of the procedure `name`. */
  latest: (name: string) => ProcedureRunRecord | undefined;
  /** The latest run of each procedure that has run, by the procedure's name. */
  list: () => readonly ProcedureRunRecord[];
  /** The runs still going, oldest first. */
  running: () => readonly ProcedureRunIdentity[];
  /** The true input values of a run still going, or `undefined` once the store no longer has them. */
  sealedInputs: (run: ProcedureRunIdentity) => ReadonlyMap<string, string> | undefined;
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
  /** Stops a run still going at the stage it reached, for `reason`. */
  stop: (run: ProcedureRunIdentity, reason: string, at: string) => void;
  /** The procedure still going that has `node` in one of its stages. */
  busy: (node: NodeIdentity) => string | undefined;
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

/** Whether `run` is a stage's work of a procedure, rather than an apply. */
export function isProcedureRun(database: Database, run: string): boolean {
  return (
    database
      .query<{ found: number }, [string]>(
        'SELECT 1 AS found FROM run WHERE identity = ? AND procedure_run IS NOT NULL',
      )
      .get(run) !== null
  );
}

/** Reads the runs the Hub gave up on that the Node has yet to end, for the answer to its report. */
export function runsToEnd(database: Database): (node: NodeIdentity) => RunIdentity[] {
  const find = database.query<{ identity: string }, [string]>(
    `SELECT identity FROM run
     WHERE node = ? AND given_up_at IS NOT NULL AND ${unsettledRun} ORDER BY recorded`,
  );
  return (node) => find.all(node).map((row) => runIdentitySchema.parse(row.identity));
}

const sealedEntry = (run: string) => `procedure-inputs/${run}`;
const inputValues = z.record(z.string(), z.string());

type ProcedureRow = {
  identity: string;
  procedure: string;
  digest: string;
  from_stage: string | null;
  inputs: string;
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
  part: string | null;
  missed: Missed | null;
  run: string | null;
};

export function procedureStore(database: Database): ProcedureStore {
  const sealed = hubStore(database);
  const insertRun = database.query(
    `INSERT INTO procedure_run (identity, recorded, procedure, digest, from_stage, inputs, state, started_at)
     VALUES (?, (SELECT COALESCE(MAX(recorded), 0) + 1 FROM procedure_run), ?, ?, ?, ?, 'running', ?)`,
  );
  const insertStage = database.query(
    `INSERT INTO procedure_stage (procedure_run, stage, name, state, work)
     VALUES (?, ?, ?, 'pending', ?)`,
  );
  const insertNode = database.query(
    'INSERT INTO procedure_stage_node (procedure_run, stage, node, steps, listed) VALUES (?, ?, ?, ?, ?)',
  );
  const find = database.query<ProcedureRow, [string]>(
    'SELECT * FROM procedure_run WHERE identity = ?',
  );
  const findLatest = database.query<ProcedureRow, [string]>(
    'SELECT * FROM procedure_run WHERE procedure = ? ORDER BY recorded DESC LIMIT 1',
  );
  const listLatest = database.query<ProcedureRow, []>(
    `SELECT * FROM procedure_run WHERE recorded IN
       (SELECT MAX(recorded) FROM procedure_run GROUP BY procedure) ORDER BY procedure`,
  );
  const listRunning = database.query<{ identity: string }, []>(
    "SELECT identity FROM procedure_run WHERE state = 'running' ORDER BY recorded",
  );
  const stagesOf = database.query<StageRow, [string]>(
    'SELECT stage, name, state, work FROM procedure_stage WHERE procedure_run = ? ORDER BY stage',
  );
  const nodesOf = database.query<NodeRow, [string]>(
    `SELECT stage, node, steps, listed, part, missed,
       (SELECT identity FROM run
        WHERE run.procedure_run = each.procedure_run AND run.procedure_stage = each.stage
          AND run.node = each.node
        ORDER BY recorded DESC LIMIT 1) AS run
     FROM procedure_stage_node AS each WHERE procedure_run = ? ORDER BY stage, node`,
  );
  const setStage = database.query(
    'UPDATE procedure_stage SET state = ? WHERE procedure_run = ? AND stage = ?',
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
  const findBusy = database.query<{ procedure: string }, [string]>(
    `SELECT procedure FROM procedure_run
     JOIN procedure_stage_node AS each ON each.procedure_run = procedure_run.identity
     WHERE state = 'running' AND node = ? ORDER BY recorded LIMIT 1`,
  );
  const findUnsettled = database.query<{ identity: string }, [string]>(
    `SELECT identity FROM run WHERE node = ? AND procedure_run IS NOT NULL AND ${unsettledRun}
     ORDER BY recorded LIMIT 1`,
  );
  const markGivenUp = database.query(
    `UPDATE run SET given_up_at = ?1 WHERE identity = ?2 AND given_up_at IS NULL AND ${unsettledRun}
       AND (SELECT heard_at FROM node_report WHERE node = run.node) IS ?3`,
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
  const read = (row: ProcedureRow): ProcedureRunRecord => {
    const nodes = Map.groupBy(nodesOf.all(row.identity), ({ stage }) => stage);
    return {
      digest: row.digest,
      endedAt: row.ended_at ?? undefined,
      from: row.from_stage ?? undefined,
      identity: procedureRunIdentitySchema.parse(row.identity),
      inputs: inputValues.parse(JSON.parse(row.inputs)),
      procedure: row.procedure,
      reason: row.reason ?? undefined,
      stages: stagesOf
        .all(row.identity)
        .map((stage) => readStage(stage, nodes.get(stage.stage) ?? [])),
      startedAt: row.started_at,
      state: row.state,
    };
  };

  const record = database.transaction((run: NewProcedureRun, at: string) => {
    const { digest, from, identity, inputs, procedure, stages } = run;
    const shown = canonicalJson(redactValue(inputs));
    insertRun.run(identity, procedure, digest, from ?? null, shown, at);
    for (const [stage, { name, nodes, rollout }] of stages.entries()) {
      insertStage.run(identity, stage, name, rollout === true ? 'rollout' : 'steps');
      for (const { listed = [], node, steps } of nodes) {
        insertNode.run(
          identity,
          stage,
          node,
          canonicalJson(recordedSteps.parse(steps)),
          canonicalJson(recordedListed.parse(listed)),
        );
      }
    }
    sealed.put(sealedEntry(identity), canonicalJson(inputs));
  });
  const end = database.transaction(
    (run: ProcedureRunIdentity, state: 'completed' | 'stopped', reason: string | null, at) => {
      if (endRun.run(state, reason, at, run).changes === 0) {
        return;
      }
      if (state === 'stopped') {
        stopStage.run(run);
      }
      sealed.remove(sealedEntry(run));
    },
  );
  const one = (row: ProcedureRow | null) => (row === null ? undefined : read(row));

  return {
    advance: (run, stage, state) => {
      setStage.run(state, run, stage);
    },
    busy: (node) => findBusy.get(node)?.procedure,
    complete: (run, at) => {
      assertInstant('at', at);
      end.immediate(run, 'completed', null, at);
    },
    get: (run) => one(find.get(run)),
    giveUp: (run, heardAt, at) => {
      assertInstant('at', at);
      return markGivenUp.run(at, run, heardAt ?? null).changes > 0;
    },
    givenUp: (run) => typeof findGivenUp.get(run)?.given_up_at === 'string',
    latest: (name) => one(findLatest.get(name)),
    list: () => listLatest.all().map(read),
    miss: (run, stage, node, missed) => {
      setMissed.run(missed, run, stage, node);
    },
    planned: (run, stage, node, part) => {
      setPart.run(canonicalJson(recordedPart.parse(part)), run, stage, node);
    },
    record: (run, at) => {
      assertInstant('at', at);
      record.immediate(run, at);
    },
    running: () =>
      listRunning.all().map(({ identity }) => procedureRunIdentitySchema.parse(identity)),
    sealedInputs: (run) => {
      const text = sealed.get(sealedEntry(run));
      if (text === undefined) {
        return undefined;
      }
      const values = inputValues.parse(JSON.parse(text));
      return new Map(Object.entries(values));
    },
    stop: (run, reason, at) => {
      assertInstant('at', at);
      end.immediate(run, 'stopped', reason, at);
    },
    unsettled: (node) => {
      const row = findUnsettled.get(node);
      return row === null ? undefined : runIdentitySchema.parse(row.identity);
    },
  };
}
