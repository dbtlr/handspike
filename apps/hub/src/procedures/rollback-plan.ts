import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { loadProcedure } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';

import { attemptWork, isRolledBack, stagesReleased } from '../database/attempts.js';
import type { ProcedureRunIdentity, RecordedMachine, StepInPlace } from '../database/attempts.js';
import { networkChecksFor } from '../database/network-hold.js';
import { procedureStore } from '../database/procedures.js';
import type { NewRollback, ProcedureRunRecord } from '../database/procedures.js';
import { composeDowns, redactedByName } from './downs.js';
import type { ComposedDowns, LeftStep } from './downs.js';
import {
  decidedMachines,
  describeDecided,
  describeUndecided,
  undecidedNodes,
  withoutEarlierMachines,
} from './machines.js';
import type { MachineChoices } from './machines.js';
import {
  downOperations,
  networkProblem,
  ProcedureRefusedError,
  rollbackSizeProblem,
} from './operations.js';
import {
  boundDowns,
  boundMachines,
  describeDowns,
  describeLeft,
  describeWarnings,
  earlierSteps,
  sha256,
  showDowns,
  sudoProblems,
} from './plan.js';
import type { PlanSettings, ShownDowns } from './plan.js';
import { startProblems, stillGoing } from './readiness.js';
import { rollbackStages } from './rollback.js';
import { describeInputs } from './status.js';

// The plan of a rollback that an operator starts: the downs of what the procedure's latest attempt has
// in place, from the procedure's file as it stands and the input values the Hub kept. Its digest binds
// those values, those downs, the pairing of each Node the operator said a machine of, and the run or
// rollback recorded last, so an approval is good for one start. It binds nothing else the Hub observes of a Node.

/** The rollback of a procedure's latest attempt, as the record and the folder have it now. */
export type ComposedRollback = {
  readonly attempt: ProcedureRunIdentity;
  /** The attempt's latest run, which has ended. */
  readonly latest: ProcedureRunRecord;
  /** The run or rollback of the procedure recorded last, which the digest binds. */
  readonly after: ProcedureRunIdentity;
  readonly digest: string;
  readonly inputs: ReadonlyMap<string, string>;
  readonly downs: ComposedDowns;
  /** What the attempt had in place when this was composed. */
  readonly inPlace: readonly StepInPlace[];
  /** What the operator said of Nodes paired again since the attempt worked on them. */
  readonly machines: readonly RecordedMachine[];
  /** The Nodes it would send a down to that the operator has yet to decide on. */
  readonly undecided: readonly NodeIdentity[];
  /** Every stage in the order it rolls back, with what the rollback leaves in place. */
  readonly stages: NewRollback['stages'];
};

/** What a rollout stage of the attempt released, which a rollback leaves. */
type LeftRelease = {
  readonly stage: string;
  readonly nodes: readonly NodeIdentity[];
  readonly why: 'released';
};

/** The plan of a rollback as `procedure plan --rollback` shows it: no sensitive input value is in it. */
export type RollbackPlan = {
  readonly procedure: string;
  /** How and when the attempt's latest run ended. */
  readonly latestRun: { readonly state: 'completed' | 'stopped'; readonly endedAt: string };
  readonly inputs: Readonly<Record<string, string>>;
  /** The stages with a down to run, in the order they roll back. */
  readonly stages: readonly ShownDowns[];
  /** What the rollback would leave in place. */
  readonly left: readonly (LeftStep | LeftRelease)[];
  readonly warnings: readonly string[];
  readonly digest: string;
};

/**
 * Composes the rollback of the latest attempt of `procedure`. Throws for one that never ran, is still
 * going or was rolled back, for input values the store no longer holds, for a folder that cannot be
 * read, for an attempt with no down to run, and for a choice in `choices` that nothing asks for.
 */
export async function composeRollback(
  { checkout, database }: Pick<PlanSettings, 'checkout' | 'database'>,
  procedure: string,
  choices?: MachineChoices,
): Promise<ComposedRollback> {
  const store = procedureStore(database);
  const latest = store.latest(procedure);
  if (latest === undefined) {
    throw new ProcedureRefusedError(
      `${procedure} has not run on this Hub, so there is nothing to roll back.`,
    );
  }
  const going = stillGoing(database, procedure);
  if (going !== undefined) {
    throw new ProcedureRefusedError(`${procedure} cannot be rolled back now. ${going}`);
  }
  const before = store.latestRollback(procedure);
  if (before !== undefined && isRolledBack(database, before.identity)) {
    throw new ProcedureRefusedError(
      `The latest attempt of ${procedure} was rolled back already, so there is nothing to roll back until it runs again.`,
    );
  }
  const file = await loadProcedure(checkout, procedure);
  const kept = store.sealedInputs(latest.identity);
  if (kept === undefined) {
    throw new ProcedureRefusedError(
      `${procedure} cannot be rolled back: the Hub’s store no longer holds the input values of its latest run, as after a reset of the store.`,
    );
  }
  // In the order the file declares them, to show; the store keeps them by name.
  const inputs = new Map([
    ...file.inputs.flatMap((name) => {
      const value = kept.get(name);
      return value === undefined ? [] : [[name, value] as const];
    }),
    ...kept,
  ]);
  const { attempt } = latest;
  const work = attemptWork(database, attempt);
  const { inPlace } = work;
  const machines = decidedMachines(database, work, choices);
  const fleet = await loadFleet(checkout);
  const downs = await composeDowns(
    { checkout, fleet, inputs, procedure: file },
    withoutEarlierMachines(inPlace, machines),
  );
  if (downs.stages.length === 0) {
    throw new ProcedureRefusedError(
      `The latest attempt of ${procedure} has no step in place that declares a down${machines.some(({ machine }) => machine === 'new') ? ', except on a machine that was replaced' : ''}, so there is nothing to roll back.`,
    );
  }
  const after = before?.identity ?? latest.identity;
  return {
    after,
    attempt,
    digest: sha256({
      after,
      ...boundMachines(machines),
      inputs: Object.fromEntries(inputs),
      procedure,
      rollback: boundDowns(downs.stages),
    }),
    downs,
    inPlace,
    inputs,
    latest,
    machines,
    stages: rollbackStages({
      approved: earlierSteps(downs),
      inPlace,
      order: file.stages.map(({ name }) => name),
      released: stagesReleased(database, attempt),
    }),
    undecided: undecidedNodes(rollbackNodes({ downs }), work, machines),
  };
}

/** The downs of `composed` by stage and Node. */
const nodesOf = ({ downs }: Pick<ComposedRollback, 'downs'>) =>
  downs.stages.flatMap(({ name: stage, nodes }) =>
    nodes.map(({ downs: each, node }) => ({
      node,
      stage,
      steps: each.map(({ inputs }) => inputs),
    })),
  );

/** Refuses a rollback that some Node could not be sent as written. */
export function checkRollback(database: Database, composed: ComposedRollback): void {
  for (const { node, stage, steps } of nodesOf(composed)) {
    const problem =
      networkProblem(database, node, steps) ??
      rollbackSizeProblem(stage, node, downOperations(networkChecksFor(database, node), steps));
    if (problem !== undefined) {
      throw new ProcedureRefusedError(`${problem}.`);
    }
  }
}

/** The Nodes it would send a down to. */
export const rollbackNodes = (composed: Pick<ComposedRollback, 'downs'>): NodeIdentity[] =>
  nodesOf(composed).map(({ node }) => node);

/** What keeps the rollback from starting on the Nodes it would send a down to. */
export const rollbackStartProblems = (
  context: Pick<PlanSettings, 'database' | 'version'>,
  composed: ComposedRollback,
): string[] => startProblems(context, rollbackNodes(composed));

const isRelease = (left: LeftStep | LeftRelease): left is LeftRelease => left.why === 'released';

// The recorded stages already stand in the order they roll back.
const leftOf = ({ downs, stages }: ComposedRollback): RollbackPlan['left'] =>
  stages.flatMap(({ name: stage, nodes, rollout = false }): RollbackPlan['left'] =>
    rollout
      ? [{ nodes: nodes.map(({ node }) => node), stage, why: 'released' as const }]
      : downs.left.filter((each) => each.stage === stage),
  );

/** Plans the rollback of the latest attempt of `procedure`. Records nothing and sends nothing. */
export async function planRollback(
  { checkout, database, version }: PlanSettings,
  procedure: string,
  choices?: MachineChoices,
): Promise<RollbackPlan> {
  const composed = await composeRollback({ checkout, database }, procedure, choices);
  checkRollback(database, composed);
  const { endedAt, state } = composed.latest;
  if (state === 'running' || endedAt === undefined) {
    throw new Error(`The latest run of ${procedure} has not ended.`);
  }
  return {
    digest: composed.digest,
    inputs: Object.fromEntries(redactedByName(composed.inputs)),
    latestRun: { endedAt, state },
    left: leftOf(composed),
    procedure,
    stages: showDowns(database, composed.downs.stages),
    warnings: [
      ...describeUndecided(composed.undecided),
      ...describeDecided(composed.machines),
      ...rollbackStartProblems({ database, version }, composed),
      ...nodesOf(composed).flatMap(({ node, steps }) =>
        sudoProblems(database, node, steps, 'down'),
      ),
      ...(state === 'completed'
        ? [
            `The attempt's latest run completed. This plan cannot show what has changed on the Nodes since.`,
          ]
        : []),
    ],
  };
}

const describeLeftWork = (left: LeftStep | LeftRelease): string =>
  isRelease(left)
    ? `Stage ${left.stage}, ${left.nodes.join(', ')}: what the stage released stays delivered. To take it back, restore the earlier text in the folder and run the procedure again.`
    : describeLeft(left);

/** The plan of a rollback as lines for a person, the digest last. */
export const describeRollbackPlan = (plan: RollbackPlan): string[] => [
  `${plan.procedure}: rollback of the attempt that ${plan.latestRun.state} ${plan.latestRun.endedAt}.`,
  ...describeInputs(plan.inputs),
  ...describeDowns(plan.stages),
  ...(plan.left.length === 0
    ? []
    : ['Left in place:', ...plan.left.map((each) => `  ${describeLeftWork(each)}`)]),
  ...describeWarnings(plan.warnings),
  `Digest: ${plan.digest}`,
];
