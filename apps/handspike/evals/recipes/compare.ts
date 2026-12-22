import { isDeepStrictEqual } from 'node:util';

import type { Script } from '@handspike/engine/layers/scripts.js';

import type { EffectiveRecipe } from './effective.js';

/**
 * What two script steps must share to count as the same step. Step names, input names and Bash
 * are the writer's own choices, so they are read by a person, not compared. Every field of a step
 * is named here, so a field the recipe format gains fails the type check until this compares it.
 */
export function stepShape(step: Script, recipe: EffectiveRecipe) {
  const {
    name,
    check: _check,
    apply: _apply,
    down,
    inputs,
    // An output matters through the step that takes it, which `inputs` and `waitsFor` compare.
    outputs: _outputs,
    // `requires` holds these three with the outputs a step takes.
    prerequisites: _prerequisites,
    packagePrerequisites: _packagePrerequisites,
    nativePrerequisites: _nativePrerequisites,
    state,
    elevation = 'user',
    checkAs,
    changesNetwork = false,
    needsFacts = [],
    passwordlessSudo,
    checkTimeoutSeconds,
    changeTimeoutSeconds,
    ...unhandled
  } = step;
  unhandled satisfies Record<PropertyKey, never>;
  return {
    state,
    // A step can be removed later only when it has a down.
    down: down !== undefined,
    elevation,
    checkAs,
    changesNetwork,
    needsFacts: needsFacts.toSorted(),
    passwordlessSudo: passwordlessSudo?.toSorted(byJson),
    inputs: Object.values(inputs)
      .map((input) => inputShape(input, step, recipe))
      .toSorted(),
    waitsFor: waitsFor(`step ${name}`, recipe),
    checkTimeoutSeconds,
    changeTimeoutSeconds,
  };
}

/**
 * An input as text, or as the step it comes from. A step can learn a value from another step
 * through an output or through a recipe reference. The Hub resolves a reference to text, so text
 * that a prerequisite takes too counts as coming from it.
 */
function inputShape(input: Script['inputs'][string], step: Script, recipe: EffectiveRecipe) {
  if (typeof input !== 'string') {
    return `from ${stepLabel(input.step, recipe)}`;
  }
  const producer = step.prerequisites?.find((name) =>
    Object.values(recipe.scripts[name]?.inputs ?? {}).includes(input),
  );
  return producer === undefined ? `text ${input}` : `from ${stepLabel(producer, recipe)}`;
}

/**
 * The values a step takes from other steps, or `undefined` when one is an output, which only a run
 * can know.
 */
function valuesTaken(step: Script, recipe: EffectiveRecipe): string[] | undefined {
  const values: string[] = [];
  for (const input of Object.values(step.inputs)) {
    if (typeof input !== 'string') {
      return undefined;
    }
    if (inputShape(input, step, recipe).startsWith('from ')) {
      values.push(input);
    }
  }
  return values.toSorted();
}

/** The values taken by the steps of each shape. Undefined when one of them is known only in a run. */
function valuesByShape(recipe: EffectiveRecipe) {
  const shapes = new Map<string, string[] | undefined>();
  for (const step of Object.values(recipe.scripts)) {
    const shape = JSON.stringify(stepShape(step, recipe));
    const values = valuesTaken(step, recipe);
    const others = shapes.has(shape) ? shapes.get(shape) : [];
    shapes.set(
      shape,
      values && others ? [...others, JSON.stringify(values)].toSorted() : undefined,
    );
  }
  return shapes;
}

/** Steps of one shape that take other values from the same steps, such as a remote for a folder. */
function valueDifferences(want: EffectiveRecipe, got: EffectiveRecipe) {
  const actual = valuesByShape(got);
  return [...valuesByShape(want)].flatMap(([shape, expected]) => {
    const values = actual.get(shape);
    return expected === undefined || values === undefined || isDeepStrictEqual(expected, values)
      ? []
      : [`  reference: ${expected.join(', ')}\n  candidate: ${values.join(', ')}`];
  });
}

/** Names a step by what it works on, because its name is the writer's own. */
function stepLabel(name: string, recipe: EffectiveRecipe): string {
  const step = recipe.scripts[name]!;
  const inputs = Object.values(step.inputs).map((input) => inputShape(input, step, recipe));
  return `${step.state} step (${inputs.toSorted().join(', ')})`;
}

/** Everything that must succeed before a declaration, directly or through another one. */
function waitsFor(id: string, recipe: EffectiveRecipe): string[] {
  const found = new Set<string>();
  const visit = (each: string) => {
    for (const need of recipe.requires[each] ?? []) {
      if (!found.has(need)) {
        found.add(need);
        visit(need);
      }
    }
  };
  visit(id);
  return [...found]
    .map((need) =>
      need.startsWith('step ') ? stepLabel(need.slice('step '.length), recipe) : need,
    )
    .toSorted();
}

/** What each file, link, key and job waits for. A step's own shape says what the step waits for. */
function nativeWaits(recipe: EffectiveRecipe) {
  return Object.fromEntries(
    Object.keys(recipe.requires)
      .filter((id) => !id.startsWith('step '))
      .map((id) => [id, waitsFor(id, recipe)] as const)
      .filter(([, waits]) => waits.length > 0),
  );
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
  const packages = recipe.packages as { items?: unknown[]; sources?: unknown } | undefined;
  // Where the writer declared each package: the scopes and the names of its uses, which are free.
  const { sources: _sources, ...declared } = packages ?? {};
  return {
    host,
    grants: recipe.grants,
    jobs: recipe.jobs,
    packages:
      packages === undefined ? undefined : { ...declared, items: declared.items?.toSorted(byJson) },
    keys: Object.values((recipe.keys ?? {}) as Record<string, unknown>).toSorted(byJson),
    scripts: Object.values(recipe.scripts)
      .map((step) => stepShape(step, recipe))
      .toSorted(byJson),
    entries: recipe.entries,
    files: recipe.files,
    waits: nativeWaits(recipe),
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
    if (isDeepStrictEqual(expected.scripts, actual.scripts)) {
      const values = valueDifferences(want, got);
      if (values.length > 0) {
        found.push(`${node}: values taken from other steps differ\n${values.join('\n')}`);
      }
    }
  }
  return found;
}
