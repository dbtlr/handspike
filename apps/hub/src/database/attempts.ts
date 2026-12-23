import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  procedureDown,
  procedureDownThing,
  procedureStep,
  procedureThing,
} from '@handspike/engine/formulas/procedures.js';
import { z } from 'zod';

import { hubStore } from '../store/store.js';
import { pairingOf } from './pairing.js';

// The attempts of a procedure: the runs and rollbacks from a first start until the procedure
// completes or is rolled back. What an attempt left in place is read from its recorded runs on every
// call and kept nowhere, so a report that arrives late changes the answer by itself.

/** The random name the Hub gives one start of a procedure or of a rollback, a UUID. */
export const procedureRunIdentitySchema = z.uuid().brand<'ProcedureRunIdentity'>();
export type ProcedureRunIdentity = z.infer<typeof procedureRunIdentitySchema>;

/** Names a step on the Node that holds its work. */
export type StepOnNode = {
  readonly node: NodeIdentity;
  readonly stage: string;
  /** The step's name. */
  readonly step: string;
};

/** Whether a Node paired again after an attempt worked on it is the same machine, or a new one. */
export const machineChoiceSchema = z.enum(['same', 'new']);
export type MachineChoice = z.infer<typeof machineChoiceSchema>;

/**
 * What the operator said of a Node in the approval of a run or a rollback. `pairing` is the one it had
 * then, the hash of its Agent's credential, or null while it was revoked.
 */
export const recordedMachines = z.array(
  z.object({
    machine: machineChoiceSchema,
    node: nodeIdentitySchema,
    pairing: z.string().nullable(),
  }),
);
export type RecordedMachine = z.infer<typeof recordedMachines>[number];

/** A step whose apply a run of the attempt started on a Node, and that no down has taken back. */
export type StepInPlace = StepOnNode & {
  /**
   * Set when the pairing that the work was done under has ended, and the operator has not said since
   * that the Node is the same machine.
   */
  readonly earlierPairing?: true;
  /** What the Hub does not know the outcome of: the step's apply, or a down of it that may have run. */
  readonly unknown?: 'apply' | 'down';
};

/** The name of the store entry with the true input values of the attempt's latest run. */
export const attemptInputsEntry = (attempt: string): string => `procedure-inputs/${attempt}`;

type LatestRow = {
  identity: string;
  attempt: string;
  kind: 'run' | 'rollback';
  state: 'running' | 'completed' | 'stopped';
  on_failure: string | null;
};

const latestOf = (database: Database, procedure: string): LatestRow | null =>
  database
    .query<LatestRow, [string]>(
      `SELECT identity, attempt, kind, state, on_failure FROM procedure_run
       WHERE procedure = ? ORDER BY recorded DESC LIMIT 1`,
    )
    .get(procedure);

/**
 * The latest run or rollback of `procedure`, or the latest before the run `start`; `undefined` for
 * none. An approval binds it, so that it is good for one start.
 */
export function latestRecorded(
  database: Database,
  procedure: string,
  start?: ProcedureRunIdentity,
): ProcedureRunIdentity | undefined {
  const row = database
    .query<{ identity: string }, [string, string | null]>(
      `SELECT identity FROM procedure_run WHERE procedure = ?1 AND (?2 IS NULL
         OR recorded < (SELECT recorded FROM procedure_run WHERE identity = ?2))
       ORDER BY recorded DESC LIMIT 1`,
    )
    .get(procedure, start ?? null);
  return row === null ? undefined : procedureRunIdentitySchema.parse(row.identity);
}

/** The attempt of the latest run of `procedure`, whether or not it is over. */
export function latestAttempt(
  database: Database,
  procedure: string,
): ProcedureRunIdentity | undefined {
  const row = latestOf(database, procedure);
  return row === null ? undefined : procedureRunIdentitySchema.parse(row.attempt);
}

type OperationRow = {
  procedure_run: string;
  earlier_pairing: number;
  kind: 'run' | 'rollback';
  procedure: string;
  stage: string;
  node: string;
  operation: string;
  status: 'pending' | 'working' | 'completed' | 'failed' | 'skipped';
  apply_started: number;
  outcome_unknown: number;
};

/**
 * The work in place after one more run of a step's apply, or `undefined` for none. An operation that
 * works or was cut short may have started its apply, so it counts, with its outcome unknown.
 */
function afterApply(before: StepInPlace | undefined, at: StepInPlace, row: OperationRow) {
  if (row.status === 'working' || row.outcome_unknown === 1) {
    return { ...at, unknown: 'apply' as const };
  }
  if (row.apply_started === 1) {
    return at;
  }
  // The check held, which tells that work already in place was done.
  return row.status === 'completed' && before !== undefined ? at : before;
}

function afterDown(before: StepInPlace | undefined, at: StepInPlace, row: OperationRow) {
  if (before === undefined || row.status === 'completed') {
    return undefined;
  }
  if (row.status === 'working' || row.outcome_unknown === 1) {
    return { ...at, unknown: 'down' as const };
  }
  // A down that ran and failed is known to have, whatever became of one before it.
  return row.apply_started === 1 && before.unknown === 'down' ? at : before;
}

/** What an attempt left behind it: its work in place, and the Nodes that may be other machines now. */
export type AttemptWork = {
  /** The steps whose work it has in place now, by stage as its runs had them and by Node. */
  readonly inPlace: readonly StepInPlace[];
  /**
   * The Nodes it worked on under a pairing that has ended, each until the operator says of the pairing
   * it has now whether it is the same machine.
   */
  readonly pairedSince: ReadonlySet<NodeIdentity>;
};

/** What the attempt left behind it, read from its runs and rollbacks in the order they started. */
export function attemptWork(database: Database, attempt: ProcedureRunIdentity): AttemptWork {
  const starts = database
    .query<{ identity: string; machines: string }, [string]>(
      'SELECT identity, machines FROM procedure_run WHERE attempt = ? ORDER BY recorded',
    )
    .all(attempt);
  const reached = Map.groupBy(
    database
      .query<{ node: string; pairing_ended: number; procedure_run: string }, [string]>(
        `SELECT DISTINCT node, pairing_ended_at IS NOT NULL AS pairing_ended, procedure_run FROM run
         JOIN procedure_run ON procedure_run.identity = run.procedure_run
         WHERE attempt = ? AND outcome IN ('accepted', 'lost')`,
      )
      .all(attempt),
    (row) => row.procedure_run,
  );
  // Nothing tells whether a run recorded before attempts were started an apply.
  const rows = database
    .query<OperationRow, [string, string, string]>(
      `SELECT run.procedure_run, kind, procedure, each.name AS stage, run.node, operation, status,
         apply_started, outcome_unknown, pairing_ended_at IS NOT NULL AS earlier_pairing
       FROM procedure_run
       JOIN procedure_stage AS each ON each.procedure_run = procedure_run.identity
       JOIN run ON run.procedure_run = each.procedure_run AND run.procedure_stage = each.stage
       JOIN run_operation ON run_operation.run = run.identity
       WHERE attempt = ? AND (kind = 'rollback' OR on_failure IS NOT NULL) AND formula IN (?, ?)
       ORDER BY procedure_run.recorded, run.recorded, position`,
    )
    .all(attempt, procedureStep.name, procedureDown.name);
  const byStart = Map.groupBy(rows, (row) => row.procedure_run);
  const inPlace = new Map<string, StepInPlace>();
  const pairedSince = new Set<NodeIdentity>();
  // A new machine has none of the work from before it was paired. The same one still has it all, which
  // the operator says of one pairing: after the next, only the operator can tell again.
  const decide = ({ machine, node, pairing }: RecordedMachine): void => {
    const stands = pairing === (pairingOf(database, node) ?? null);
    for (const [key, { earlierPairing, ...step }] of inPlace) {
      if (step.node !== node || earlierPairing !== true) {
        continue;
      }
      if (machine === 'new') {
        inPlace.delete(key);
      } else if (stands) {
        inPlace.set(key, step);
      }
    }
    if (machine === 'new' || stands) {
      pairedSince.delete(node);
    }
  };
  const fold = (row: OperationRow): void => {
    const { kind, procedure, stage } = row;
    const idOf = kind === 'run' ? procedureThing : procedureDownThing;
    const at: StepInPlace = {
      ...(row.earlier_pairing === 1 && { earlierPairing: true }),
      node: nodeIdentitySchema.parse(row.node),
      stage,
      step: row.operation.slice(idOf({ name: '', procedure, stage }).length),
    };
    const key = JSON.stringify([at.stage, at.node, at.step]);
    const before = inPlace.get(key);
    const after = kind === 'run' ? afterApply(before, at, row) : afterDown(before, at, row);
    if (after === undefined) {
      inPlace.delete(key);
    } else {
      inPlace.set(key, after);
    }
  };
  for (const { identity, machines } of starts) {
    for (const said of recordedMachines.parse(JSON.parse(machines))) {
      decide(said);
    }
    for (const { node, pairing_ended: ended } of reached.get(identity) ?? []) {
      if (ended === 1) {
        pairedSince.add(nodeIdentitySchema.parse(node));
      }
    }
    for (const row of byStart.get(identity) ?? []) {
      fold(row);
    }
  }
  return { inPlace: [...inPlace.values()], pairedSince };
}

/** The steps whose work the attempt has in place now. */
export const stepsInPlace = (
  database: Database,
  attempt: ProcedureRunIdentity,
): readonly StepInPlace[] => attemptWork(database, attempt).inPlace;

/** The rollout stages that runs of the attempt released, each with the Nodes the last one selected. */
export function stagesReleased(
  database: Database,
  attempt: ProcedureRunIdentity,
): readonly { readonly stage: string; readonly nodes: readonly NodeIdentity[] }[] {
  const rows = database
    .query<{ stage: string; node: string }, [string]>(
      `SELECT released.stage, node FROM procedure_release AS released
       JOIN procedure_run ON procedure_run.identity = released.procedure_run
       JOIN procedure_stage AS each
         ON each.procedure_run = released.procedure_run AND each.name = released.stage
       JOIN procedure_stage_node AS selected
         ON selected.procedure_run = each.procedure_run AND selected.stage = each.stage
       WHERE attempt = ? ORDER BY each.stage, node`,
    )
    .all(attempt);
  return [...Map.groupBy(rows, ({ stage }) => stage)].map(([stage, selected]) => ({
    nodes: selected.map(({ node }) => nodeIdentitySchema.parse(node)),
    stage,
  }));
}

// Whether the attempt was rolled back: its latest rollback completed, or stopped and a late report
// has since settled the last of its downs. A rollback records a down for every step in place that
// declares one, so none of those in place means that no step with a down is.
function rolledBack(database: Database, { attempt, identity, kind, state }: LatestRow): boolean {
  if (kind !== 'rollback' || state === 'running') {
    return false;
  }
  if (state === 'completed') {
    return true;
  }
  const downs = database
    .query<{ stage: string; node: string; step: string }, [string]>(
      `SELECT each.name AS stage, node, json_extract(down.value, '$.name') AS step
       FROM procedure_stage AS each
       JOIN procedure_stage_node AS held
         ON held.procedure_run = each.procedure_run AND held.stage = each.stage
       JOIN json_each(held.steps) AS down
       WHERE each.procedure_run = ?`,
    )
    .all(identity);
  const inPlace = stepsInPlace(database, procedureRunIdentitySchema.parse(attempt));
  return !downs.some((down) =>
    inPlace.some(
      ({ node, stage, step }) => node === down.node && stage === down.stage && step === down.step,
    ),
  );
}

/** The procedures whose latest attempt has work in place on `node`, which a rollback could reach. */
export const proceduresInPlace = (database: Database, node: NodeIdentity): readonly string[] =>
  database
    .query<{ procedure: string }, [string]>(
      `SELECT DISTINCT procedure FROM procedure_run
       JOIN run ON run.procedure_run = procedure_run.identity
       WHERE run.node = ? ORDER BY procedure`,
    )
    .all(node)
    .flatMap(({ procedure }) => {
      const latest = latestOf(database, procedure)!;
      const held =
        !rolledBack(database, latest) &&
        stepsInPlace(database, procedureRunIdentitySchema.parse(latest.attempt)).some(
          (step) => step.node === node,
        );
      return held ? [procedure] : [];
    });

/** Whether `rollback` ended its attempt: it completed, or late reports settled its last downs. */
export function isRolledBack(database: Database, rollback: ProcedureRunIdentity): boolean {
  const row = database
    .query<LatestRow, [string]>(
      'SELECT identity, attempt, kind, state, on_failure FROM procedure_run WHERE identity = ?',
    )
    .get(rollback);
  return row !== null && rolledBack(database, row);
}

/**
 * The attempt that a run of `procedure` started now continues, or `undefined` when it starts a new
 * one: at the first run, after a run that completed with no rollback since, and once the attempt was
 * rolled back.
 */
export function attemptToContinue(
  database: Database,
  procedure: string,
): ProcedureRunIdentity | undefined {
  const row = latestOf(database, procedure);
  if (row === null || rolledBack(database, row)) {
    return undefined;
  }
  // A run recorded before attempts were says nothing a rollback could use.
  const over = row.kind === 'run' && (row.on_failure === null || row.state === 'completed');
  return over ? undefined : procedureRunIdentitySchema.parse(row.attempt);
}

/**
 * Deletes the true input values of the latest attempt of `procedure` once it was rolled back, when
 * nothing can need them again. Runs inside the transaction that may have ended the attempt.
 */
export function forgetRolledBackInputs(database: Database, procedure: string): void {
  const row = latestOf(database, procedure);
  if (row !== null && rolledBack(database, row)) {
    hubStore(database).remove(attemptInputsEntry(row.attempt));
  }
}

/** The procedure whose run or rollback sent the Node's run `run`, if any did. */
export const procedureOf = (database: Database, run: string): string | undefined =>
  database
    .query<{ procedure: string }, [string]>(
      `SELECT procedure FROM procedure_run
       WHERE identity = (SELECT procedure_run FROM run WHERE identity = ?)`,
    )
    .get(run)?.procedure;
