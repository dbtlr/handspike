import { isDeepStrictEqual } from 'node:util';

import type { EffectiveRecipe } from './effective.js';

type Step = {
  state?: string;
  down?: string;
  elevation?: string;
  checkAs?: string;
  changesNetwork?: boolean;
  needsFacts?: string[];
  passwordlessSudo?: { command: string; args: string[] }[];
  inputs?: Record<string, unknown>;
  outputs?: string[];
  checkTimeoutSeconds?: number;
  changeTimeoutSeconds?: number;
};

/**
 * What two script steps must share to count as the same step. Step names, input names and Bash
 * are the writer's own choices, so they are read by a person, not compared.
 */
function stepShape(step: Step) {
  const inputs = Object.values(step.inputs ?? {});
  return {
    state: step.state,
    // A step can be removed later only when it has a down.
    down: step.down !== undefined,
    elevation: step.elevation ?? 'user',
    checkAs: step.checkAs,
    changesNetwork: step.changesNetwork ?? false,
    needsFacts: [...(step.needsFacts ?? [])].toSorted(),
    passwordlessSudo: step.passwordlessSudo?.toSorted(byJson),
    outputs: step.outputs?.length ?? 0,
    stepInputs: inputs.filter((input) => typeof input === 'object').length,
    textInputs: inputs.filter((input) => typeof input === 'string').toSorted(),
    checkTimeoutSeconds: step.checkTimeoutSeconds,
    changeTimeoutSeconds: step.changeTimeoutSeconds,
  };
}

const byJson = (a: unknown, b: unknown) => JSON.stringify(a).localeCompare(JSON.stringify(b));

/** The parts of a recipe a writer has no choice about, in an order that ignores the writer's. */
function comparable(recipe: EffectiveRecipe) {
  // The Node file's own grants are one source of the effective grants, which `grants` compares.
  const {
    notes: _notes,
    tags: _tags,
    grants: _grants,
    ...host
  } = recipe.host as Record<string, unknown>;
  const packages = recipe.packages as { items?: unknown[] } | undefined;
  return {
    host,
    grants: recipe.grants,
    jobs: recipe.jobs,
    packages:
      packages === undefined ? undefined : { ...packages, items: packages.items?.toSorted(byJson) },
    keys: Object.values((recipe.keys ?? {}) as Record<string, unknown>).toSorted(byJson),
    scripts: Object.values(recipe.scripts as Record<string, Step>)
      .map(stepShape)
      .toSorted(byJson),
    entries: recipe.entries,
    files: recipe.files,
  };
}

/**
 * Each way a candidate checkout's effective recipes differ from a reference's, as sentences.
 * Empty when they agree. Tags and declaration names may differ.
 */
export function differences(
  reference: Record<string, EffectiveRecipe>,
  candidate: Record<string, EffectiveRecipe>,
): string[] {
  const found: string[] = [];
  const nodes = [...new Set([...Object.keys(reference), ...Object.keys(candidate)])].toSorted();
  for (const node of nodes) {
    const want = reference[node];
    const got = candidate[node];
    if (want === undefined || got === undefined) {
      found.push(`${node}: only the ${want === undefined ? 'candidate' : 'reference'} declares it`);
      continue;
    }
    const expected = comparable(want);
    const actual = comparable(got);
    for (const part of Object.keys(expected) as (keyof typeof expected)[]) {
      if (!isDeepStrictEqual(expected[part], actual[part])) {
        found.push(
          `${node}: ${part} differ\n  reference: ${JSON.stringify(expected[part])}\n  candidate: ${JSON.stringify(actual[part])}`,
        );
      }
    }
  }
  return found;
}
