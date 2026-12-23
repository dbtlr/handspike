import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { loadProcedure } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';

import { stagesReleased, stepsInPlace } from '../database/attempts.js';
import type { StepInPlace, StepOnNode } from '../database/attempts.js';
import { reachedNetworkCheck } from '../database/network-hold.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type {
  NewRollback,
  ProcedureRunRecord,
  RecordedEarlier,
  RollbackRecord,
} from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { composeDowns } from './downs.js';
import type { ComposedDowns } from './downs.js';

// What a rollback is made of: when a stopped run starts one, the downs it runs and the folder's
// reading of them. A rollback is recorded from what its approval bound, never from the folder as it
// is when the step fails, so that an edit since then stops it before its next stage.

const keyOf = ({ node, stage, step }: StepOnNode): string => JSON.stringify([stage, node, step]);

/**
 * Whether the stop of the stage `index` of `record` starts a rollback: a step failed, and the Hub
 * knows how every step of the stage ended on every one of its Nodes. A network check that failed
 * after a step is another stop, which leaves the Node to its recovery.
 */
export function startsRollback(
  database: Database,
  { onFailure, stages }: ProcedureRunRecord,
  index: number,
): boolean {
  const stage = stages[index];
  if (onFailure !== 'rollback' || stage === undefined || stage.rollout === true) {
    return false;
  }
  const store = procedureStore(database);
  const runs = stage.nodes.map(({ run }) =>
    run === undefined ? undefined : runStore(database).get(run),
  );
  const known = runs.every(
    (run) =>
      run?.endedAt !== undefined &&
      !store.givenUp(run.run) &&
      run.operations.every(({ outcomeUnknown }) => !outcomeUnknown),
  );
  const checkFailed = runs.some((run) =>
    run?.operations.some(
      ({ id, network, status }) =>
        network !== undefined && status === 'failed' && reachedNetworkCheck(database, run, id),
    ),
  );
  const failed = runs.some((run) =>
    run?.operations.some(({ neverRan, status }) => status === 'failed' && !neverRan),
  );
  return known && failed && !checkFailed;
}

/**
 * What the approval of a run binds of every step a rollback could reach, on each Node in the order
 * the downs run: the run's own steps, and those that earlier runs left in place.
 */
export function approvedSteps({
  earlier,
  stages,
}: Pick<ProcedureRunRecord, 'earlier' | 'stages'>): RecordedEarlier[] {
  const own = stages.flatMap(({ name: stage, nodes }) =>
    nodes.flatMap(({ node, steps }) =>
      steps
        .toReversed()
        .map(({ action, down, name: step }): RecordedEarlier =>
          down === undefined
            ? { action, down: null, node, stage, step, why: 'no-down' }
            : { action, down, node, stage, step },
        ),
    ),
  );
  const covered = new Set(own.map(keyOf));
  return [...own, ...earlier.filter((each) => !covered.has(keyOf(each)))];
}

function rollbackNode(
  node: NodeIdentity,
  steps: readonly RecordedEarlier[],
  held: ReadonlyMap<string, StepInPlace>,
): NewRollback['stages'][number]['nodes'][number] {
  return {
    downs: steps.flatMap((each) => {
      const unknown = held.get(keyOf(each))?.unknown;
      const { action = false, down: digest, step: name } = each;
      return digest === null
        ? []
        : [{ action, digest, name, ...(unknown !== undefined && { unknown }) }];
    }),
    left: steps.flatMap(({ action, down, step: name, why = 'step-undeclared' }) =>
      down === null ? [{ ...(action !== undefined && { action }), name, why }] : [],
    ),
    node,
  };
}

/**
 * The stages of a rollback in the order they roll back: a down for each step in place that `approved`
 * has one for, and everything the rollback leaves. `order` names the procedure's stages as written.
 */
export function rollbackStages({
  approved,
  inPlace,
  order,
  released,
}: {
  readonly approved: readonly RecordedEarlier[];
  readonly inPlace: readonly StepInPlace[];
  readonly order: readonly string[];
  readonly released: ReturnType<typeof stagesReleased>;
}): NewRollback['stages'] {
  const held = new Map(inPlace.map((each) => [keyOf(each), each]));
  const bound = new Set(approved.map(keyOf));
  const steps: readonly RecordedEarlier[] = [
    ...approved.filter((each) => held.has(keyOf(each))),
    // The approval covers no down for a step it does not name.
    ...inPlace
      .filter((each) => !bound.has(keyOf(each)))
      .map(({ node, stage, step }) => ({ down: null, node, stage, step })),
  ];
  const stages = [...Map.groupBy(steps, ({ stage }) => stage)].map(([name, each]) => ({
    name,
    nodes: [...Map.groupBy(each, ({ node }) => node)]
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([node, on]) => rollbackNode(node, on, held)),
  }));
  const delivered = released.map(({ nodes, stage: name }) => ({
    name,
    nodes: nodes.map((node) => ({ downs: [], left: [{ why: 'released' as const }], node })),
    rollout: true,
  }));
  // A stage the procedure no longer declares comes last.
  return [...stages, ...delivered].toSorted(
    (a, b) => order.indexOf(b.name) - order.indexOf(a.name),
  );
}

/** Whether a stage of a rollback has a down to run, and is not passed over. */
export const hasDowns = ({ nodes }: NewRollback['stages'][number]): boolean =>
  nodes.some(({ downs }) => downs.length > 0);

/**
 * The rollback that the stop of the stage `index` of `record` starts under the approval of that run,
 * or `undefined` when it starts none or no step in place declares a down.
 */
export function rollbackAfter(
  database: Database,
  record: ProcedureRunRecord,
  index: number,
): NewRollback | undefined {
  if (!startsRollback(database, record, index)) {
    return undefined;
  }
  const { attempt, digest, order } = record;
  const stages = rollbackStages({
    approved: approvedSteps(record),
    inPlace: stepsInPlace(database, attempt),
    order,
    released: stagesReleased(database, attempt),
  });
  return stages.some(hasDowns)
    ? { attempt, digest, identity: newProcedureRunIdentity(), stages }
    : undefined;
}

/** Every down of `rollback` as the folder has it now, those that already ran included. */
export async function readDowns(
  checkout: string,
  { procedure: name, stages }: RollbackRecord,
  inputs: ReadonlyMap<string, string>,
): Promise<ComposedDowns> {
  const [procedure, fleet] = [await loadProcedure(checkout, name), await loadFleet(checkout)];
  const steps = stages.flatMap(({ name: stage, nodes }) =>
    nodes.flatMap(({ downs, node }) => downs.map((down) => ({ node, stage, step: down.name }))),
  );
  return composeDowns({ checkout, fleet, inputs, procedure }, steps);
}
