import { isDeepStrictEqual } from 'node:util';

import {
  failureChoice,
  isRollout,
  loadProcedure,
  procedureNames,
  stageNodes,
} from '@handspike/engine/fleet/procedures.js';
import type { FailureChoice, Procedure, StepStage } from '@handspike/engine/fleet/procedures.js';
import { loadFleet } from '@handspike/engine/fleet/repo.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import type { ListedNode } from '@handspike/engine/fleet/rollouts.js';
import { composeNodeVariables } from '@handspike/engine/layers/compose.js';
import type { ProcedureStep } from '@handspike/engine/layers/scripts.js';
import type { Variables } from '@handspike/engine/layers/variables.js';

/** One step as a Node gets it, by what the writer has no choice about, with its Bash to read. */
type EffectiveStep = {
  readonly name: string;
  /** Whether nothing can tell that the step's work is done. */
  readonly action: boolean;
  /** Whether a rollback takes the step's work back. */
  readonly down: boolean;
  readonly inputs: readonly string[];
  readonly elevation: string;
  readonly checkAs: string | undefined;
  readonly changesNetwork: boolean;
  readonly passwordlessSudo: unknown;
  readonly checkTimeoutSeconds: number;
  readonly changeTimeoutSeconds: number;
  readonly check: string | undefined;
  readonly apply: string;
};

/**
 * What a rollout stage lists for a Node, by what each declaration manages. `together` holds what a use
 * lists: the use then keeps a part it gains later in the same stage, which a single entry does not.
 */
type EffectiveRollout = {
  readonly together: readonly string[];
  readonly singly: readonly string[];
};

/** What a procedure comes to: its stages in order, and each Node's steps or listed declarations in each. */
export type EffectiveProcedure = {
  readonly inputs: readonly string[];
  /** What a failed step does, whether the file says so or leaves it to the default. */
  readonly onFailure: FailureChoice;
  readonly stages: readonly {
    readonly name: string;
    readonly nodes: Readonly<Record<string, readonly EffectiveStep[] | EffectiveRollout>>;
  }[];
};

/** A step is named by the text its Node gets, because its name is the writer's. */
function effectiveRollout({ declared, listed }: ListedNode): EffectiveRollout {
  const together: string[] = [];
  const singly: string[] = [];
  for (const [thing, entries] of listed) {
    const { kind, value } = declared.get(thing)!;
    const target =
      kind === 'step'
        ? `step (${Object.values(value.inputs).map(String).toSorted().join(', ')})`
        : thing;
    (entries.some((entry) => entry.startsWith('use ')) ? together : singly).push(target);
  }
  return { singly: singly.toSorted(), together: together.toSorted() };
}

/**
 * An input as its Node gets it, with each procedure input as its position in the procedure's list,
 * since its name is the writer's. An output is named by the position of the step it comes from.
 */
function inputOf(
  input: ProcedureStep['inputs'][string],
  { inputs }: Procedure,
  stage: StepStage,
  variables: Variables,
): string {
  if (typeof input !== 'string') {
    return `output of step ${stage.steps.findIndex(({ name }) => name === input.step) + 1}`;
  }
  const text = input.replaceAll(/\$\$?\{([^}]*)\}/gu, (token, name: string) => {
    if (token.startsWith('$$')) {
      return token.slice(1);
    }
    const position = inputs.indexOf(name);
    if (position !== -1) {
      return `<input ${position + 1}>`;
    }
    const value = variables.get(name);
    if (value === undefined) {
      throw new Error(`stage ${stage.name}: ${name} is neither an input nor a variable`);
    }
    return String(value);
  });
  return `text ${text}`;
}

/** Every field of a step is named here, so one the format gains fails the type check. */
function effectiveStep(
  step: ProcedureStep,
  procedure: Procedure,
  stage: StepStage,
  variables: Variables,
): EffectiveStep {
  const {
    name,
    check,
    apply,
    down,
    inputs,
    // An output matters through the step that takes it.
    outputs: _outputs,
    elevation = 'user',
    checkAs,
    changesNetwork = false,
    passwordlessSudo,
    checkTimeoutSeconds,
    changeTimeoutSeconds,
    ...unhandled
  } = step;
  unhandled satisfies Record<PropertyKey, never>;
  return {
    name,
    action: check === undefined,
    down: down !== undefined,
    inputs: Object.values(inputs)
      .map((input) => inputOf(input, procedure, stage, variables))
      .toSorted(),
    elevation,
    checkAs,
    changesNetwork,
    passwordlessSudo,
    checkTimeoutSeconds,
    changeTimeoutSeconds,
    check,
    apply,
  };
}

/**
 * Every procedure of a checkout by its name. It throws the Hub's own error for a file the Hub would
 * refuse or a stage that selects no Node.
 */
export async function effectiveProcedures(
  checkout: string,
): Promise<Record<string, EffectiveProcedure>> {
  const fleet = await loadFleet(checkout);
  const variables = new Map<string, Variables>();
  for (const host of fleet.hosts) {
    variables.set(host.name, await composeNodeVariables(checkout, host));
  }
  const rollouts = await readRollouts(checkout);
  const found: Record<string, EffectiveProcedure> = {};
  for (const name of await procedureNames(checkout)) {
    const procedure = await loadProcedure(checkout, name);
    const { name: _name, inputs, onFailure: _onFailure, stages, ...unhandled } = procedure;
    unhandled satisfies Record<PropertyKey, never>;
    found[name] = {
      inputs,
      onFailure: failureChoice(procedure),
      stages: stages.map((stage) => {
        if (isRollout(stage)) {
          const { name: stageName, on: _on, rollout: _rollout, ...more } = stage;
          more satisfies Record<PropertyKey, never>;
          const listed = rollouts.find(
            (each) => each.procedure === name && each.stage === stageName,
          )!;
          return {
            name: stageName,
            nodes: Object.fromEntries(
              [...listed.nodes].map(([node, each]) => [node, effectiveRollout(each)]),
            ),
          };
        }
        const { name: stageName, on: _on, steps, ...more } = stage;
        more satisfies Record<PropertyKey, never>;
        return {
          name: stageName,
          nodes: Object.fromEntries(
            stageNodes(fleet, name, stage).map((host) => [
              host.name,
              steps.map((step) => effectiveStep(step, procedure, stage, variables.get(host.name)!)),
            ]),
          ),
        };
      }),
    };
  }
  return found;
}

/** What two steps must share: their names and Bash are the writer's, and a person reads those. */
const stepShape = ({ name: _name, check: _check, apply: _apply, ...shape }: EffectiveStep) => shape;

const stageShape = ({ nodes }: EffectiveProcedure['stages'][number]) =>
  Object.fromEntries(
    Object.entries(nodes).map(([node, work]) => [
      node,
      'together' in work ? work : work.map(stepShape),
    ]),
  );

/**
 * Whether a candidate lists on a Node what the reference does. A use in place of a single entry
 * agrees, because it holds the same and what the use gains later. A single entry in place of a use
 * does not.
 */
function sameRollout(want: EffectiveRollout, got: EffectiveRollout): boolean {
  const all = ({ singly, together }: EffectiveRollout) => [...singly, ...together].toSorted();
  return (
    got.singly.every((target) => want.singly.includes(target)) &&
    isDeepStrictEqual(all(want), all(got))
  );
}

type StageShape = ReturnType<typeof stageShape>;

const sameStage = (want: StageShape, got: StageShape): boolean =>
  isDeepStrictEqual(Object.keys(want).toSorted(), Object.keys(got).toSorted()) &&
  Object.entries(want).every(([node, expected]) => {
    const actual = got[node]!;
    return 'together' in expected && 'together' in actual
      ? sameRollout(expected, actual)
      : isDeepStrictEqual(expected, actual);
  });

/**
 * Each way a candidate's procedures differ from the reference's, as sentences. A prompt names each
 * procedure and its inputs, because the operator types both.
 */
export function procedureDifferences(
  reference: Record<string, EffectiveProcedure>,
  candidate: Record<string, EffectiveProcedure>,
): string[] {
  const names = [...new Set([...Object.keys(reference), ...Object.keys(candidate)])].toSorted();
  return names.flatMap((name) => {
    const want = reference[name];
    const got = candidate[name];
    if (want === undefined || got === undefined) {
      return [
        `procedure ${name}: only the ${want === undefined ? 'candidate' : 'reference'} declares it`,
      ];
    }
    const found: string[] = [];
    if (!isDeepStrictEqual(want.inputs, got.inputs)) {
      found.push(
        `procedure ${name}: inputs differ\n  reference: ${want.inputs.join(', ')}\n  candidate: ${got.inputs.join(', ')}`,
      );
    }
    if (want.onFailure !== got.onFailure) {
      found.push(
        `procedure ${name}: what a failed step does differs\n  reference: ${want.onFailure}\n  candidate: ${got.onFailure}`,
      );
    }
    if (want.stages.length !== got.stages.length) {
      const list = ({ stages }: EffectiveProcedure) =>
        stages.map((stage) => `${stage.name} on ${Object.keys(stage.nodes).join(', ')}`).join('; ');
      return [
        ...found,
        `procedure ${name}: stages differ\n  reference: ${list(want)}\n  candidate: ${list(got)}`,
      ];
    }
    for (const [index, stage] of want.stages.entries()) {
      const expected = stageShape(stage);
      const actual = stageShape(got.stages[index]!);
      if (!sameStage(expected, actual)) {
        found.push(
          `procedure ${name}: stage ${index + 1} differs\n  reference: ${JSON.stringify(expected)}\n  candidate: ${JSON.stringify(actual)}`,
        );
      }
    }
    return found;
  });
}
