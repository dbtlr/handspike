import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { redactValue } from '@handspike/engine/capture/redact.js';
import { isRollout, stageSteps } from '@handspike/engine/fleet/procedures.js';
import type { Procedure, StepStage } from '@handspike/engine/fleet/procedures.js';
import type { Fleet } from '@handspike/engine/fleet/repo.js';
import type { Host } from '@handspike/engine/fleet/schema.js';
import { composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { ProcedureDownInputs, ProcedureStepInputs } from '@handspike/engine/layers/scripts.js';
import type { Variables } from '@handspike/engine/layers/variables.js';

import type { StepInPlace, StepOnNode } from '../database/attempts.js';
import type { RecordedLeft } from '../database/procedures.js';

// The downs that would take back what an attempt left in place: composed from the procedure's file as
// it stands, for the Node that holds the work, whatever the stage selects now.

/** One down as its Node would receive it. */
export type ComposedDown = Pick<StepInPlace, 'unknown'> & {
  readonly inputs: ProcedureDownInputs;
  /** The same down filled in with redacted inputs and variables, to show. */
  readonly shown: ProcedureDownInputs;
};

/** A step in place, with `why` set for one that a rollback leaves alone whatever the folder declares. */
type HeldStep = StepInPlace & { readonly why?: RecordedLeft['why'] };

/** A step whose work a rollback would leave in place. */
export type LeftStep = StepOnNode & {
  /** Whether the step has no check; absent when the folder no longer declares the step. */
  readonly action?: boolean;
  readonly why: Exclude<RecordedLeft['why'], 'released'>;
};

export type ComposedDowns = {
  /** The stages with a down to run, in the order they roll back. */
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: readonly {
      readonly node: NodeIdentity;
      /** In the order they run, the reverse of the order written. */
      readonly downs: readonly ComposedDown[];
    }[];
  }[];
  readonly left: readonly LeftStep[];
};

/** Values by name, a sensitive one redacted, to show. */
export const redactedByName = (values: Variables): Map<string, string> =>
  new Map([...values].map(([name, value]) => [name, String(redactValue(String(value), name))]));

const isChecked = (step: ProcedureStepInputs): step is ProcedureStepInputs & { check: string } =>
  step.check !== undefined;

/**
 * The names of `held` and of the steps their inputs take outputs from, directly or through one
 * another. A step takes outputs only from the steps above it.
 */
function withSources(
  held: Iterable<string>,
  steps: readonly Pick<ProcedureStepInputs, 'inputs' | 'name'>[],
): ReadonlySet<string> {
  const needed = new Set(held);
  for (const { inputs, name } of steps.toReversed()) {
    if (needed.has(name)) {
      for (const input of Object.values(inputs)) {
        if (typeof input !== 'string') {
          needed.add(input.step);
        }
      }
    }
  }
  return needed;
}

// The steps whose checks supply the outputs `step` takes, directly or through one another. They stand
// in the order written, so each comes after the steps it takes outputs from itself. The loader refuses
// a down that would need an action's output, so each has a check.
function readsOf(step: ProcedureStepInputs, steps: readonly ProcedureStepInputs[]) {
  const needed = withSources([step.name], steps);
  return steps.filter(({ name }) => name !== step.name && needed.has(name)).filter(isChecked);
}

/** The down of each step of a stage that declares one, by the step's name. */
export function downsOf(steps: readonly ProcedureStepInputs[]): Map<string, ProcedureDownInputs> {
  return new Map(
    steps.flatMap((step) =>
      step.down === undefined
        ? []
        : [[step.name, { ...step, down: step.down, reads: readsOf(step, steps) }] as const],
    ),
  );
}

function whyLeft(
  { stages }: Procedure,
  host: Host | undefined,
  at: HeldStep,
): Pick<LeftStep, 'action' | 'why'> | undefined {
  const stage = stages.find(({ name }) => name === at.stage);
  const step =
    stage === undefined || isRollout(stage)
      ? undefined
      : stage.steps.find(({ name }) => name === at.step);
  const action = step && { action: step.check === undefined };
  if (at.why === 'new-machine') {
    return { ...action, why: at.why };
  }
  if (host === undefined) {
    return { ...action, why: 'node-undeclared' };
  }
  if (step === undefined) {
    return { why: 'step-undeclared' };
  }
  return step.down === undefined ? { ...action, why: 'no-down' } : undefined;
}

/**
 * Composes the down of every step of `inPlace` that `procedure` declares one for, filled in with
 * `inputs`, and names each step that has none to run or that it leaves alone. Throws for a down that
 * cannot be filled in.
 */
export async function composeDowns(
  {
    checkout,
    fleet,
    inputs,
    procedure,
  }: {
    readonly checkout: string;
    readonly fleet: Fleet;
    readonly inputs: ReadonlyMap<string, string>;
    readonly procedure: Procedure;
  },
  inPlace: readonly HeldStep[],
): Promise<ComposedDowns> {
  const hosts = new Map(fleet.hosts.map((host) => [host.name, host]));
  const order = procedure.stages.map(({ name }) => name);
  const left = inPlace
    .flatMap((held) => {
      const { node, stage, step } = held;
      const why = whyLeft(procedure, hosts.get(node), held);
      return why === undefined ? [] : [{ ...why, node, stage, step }];
    })
    .toSorted((a, b) => order.indexOf(b.stage) - order.indexOf(a.stage));
  const kept = new Set(left.map(({ node, stage, step }) => JSON.stringify([stage, node, step])));
  const downs = inPlace.filter(
    ({ node, stage, step }) => !kept.has(JSON.stringify([stage, node, step])),
  );

  const composeNode = async (stage: StepStage, host: Host, held: readonly StepInPlace[]) => {
    // One reading fills in both, so the plan shows what its digest approves.
    const variables = await composeNodeVariables(checkout, host);
    // No other step may keep the downs from being filled in: an edit can have left it without a value.
    const needed = withSources(
      held.map(({ step }) => step),
      stage.steps,
    );
    const part = { ...stage, steps: stage.steps.filter(({ name }) => needed.has(name)) };
    const fill = (values: Variables, given: ReadonlyMap<string, string>) =>
      downsOf(stageSteps(values, host, procedure.name, part, given));
    const filled = fill(variables, inputs);
    const shown = fill(redactedByName(variables), redactedByName(inputs));
    return {
      downs: stage.steps.toReversed().flatMap(({ name }): ComposedDown[] => {
        const found = held.find(({ step }) => step === name);
        return found === undefined
          ? []
          : [
              {
                inputs: filled.get(name)!,
                shown: shown.get(name)!,
                ...(found.unknown !== undefined && { unknown: found.unknown }),
              },
            ];
      }),
      node: nodeIdentitySchema.parse(host.name),
    };
  };

  const stages = await Promise.all(
    procedure.stages.toReversed().flatMap((stage) => {
      const held = downs.filter((each) => each.stage === stage.name);
      if (isRollout(stage) || held.length === 0) {
        return [];
      }
      const byNode = Map.groupBy(held, ({ node }) => node);
      return [
        (async () => ({
          name: stage.name,
          nodes: await Promise.all(
            [...byNode]
              .toSorted(([a], [b]) => (a < b ? -1 : 1))
              .map(async ([node, steps]) => composeNode(stage, hosts.get(node)!, steps)),
          ),
        }))(),
      ];
    }),
  );
  return { left, stages };
}
