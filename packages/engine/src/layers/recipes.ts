import { InvalidFleetFileError } from '../fleet/repo.js';
import { orderScripts, recipeStepDeclarationOf, scriptStep } from './scripts.js';
import type { RecipeStepDeclaration, Script } from './scripts.js';
import { checkName, isMap, selectValue } from './values.js';
import type { Origin, Scoped, ValuePath } from './values.js';
import { substituteText, substituteWith } from './variables.js';
import type { Variables } from './variables.js';

// `recipes.yaml` declares named recipes and the uses that place them. The Hub expands every use
// into ordinary script steps before planning, so each step's targets and the steps it waits for
// are known before anything runs. A reference passes a known value and the steps that must
// succeed first. It never passes ownership: only the step that declares a target manages it.

/** A use's value for one input: known text, or a reference to a value another use exposes. */
type Binding = string | { ref: string };
type Use = { recipe: string; with: Record<string, Binding>; compose: Record<string, Use> };
/** A value a recipe exposes to its callers, or the name of one its own use exposes. */
type Exposure = { value: string; requires: string[] } | { from: string };
type Definition = {
  inputs: string[];
  steps: Record<string, RecipeStepDeclaration>;
  use: Record<string, Use>;
  expose: Record<string, Exposure>;
};
export type RecipeParts = {
  definitions: Map<string, Scoped<Definition>[]>;
  /** The Node's own uses. `null` withdraws one. */
  uses: Map<string, Scoped<Use | null>[]>;
};

/**
 * A placed step that must succeed first, and the references that carried that requirement, the
 * producer's first. Each names a place in `recipes.yaml`, such as `use.api.compose.editor.with.directory`.
 */
export type Requirement = { step: string; through: string[] };
/**
 * One use that places a step: where it is declared, the scopes whose declaration of it took
 * effect, the recipe it names and the scopes that recipe's effective definition came from.
 */
export type PlacingUse = { at: string; scopes: string[]; recipe: string; recipeScopes: string[] };
/**
 * Why a placed step is in the plan: the uses that placed it, outermost first, the recipe step it
 * comes from, and the steps it waits for. It names places and scopes, never input values.
 */
export type Placement = { uses: PlacingUse[]; at: string; requires: Requirement[] };

/** A value known when the Hub plans, and the placed steps that must succeed before it holds. */
type Known = { text: string; after: Requirement[] };
type Placed = { steps: Script[]; placements: Map<string, Placement>; exposes: Map<string, Known> };
/** An effective declaration and the scopes it came from. */
type Selected<T> = { value: T; scopes: string[] };
type Definitions = ReadonlyMap<string, Selected<Definition>>;
/** Resolves a use's text, with the fleet's variables or with the enclosing recipe's inputs. */
type Resolve = (text: string, at: string) => Known;
type RefOf = (ref: string, at: string) => Known;

function onlyFields(where: string, value: Record<string, unknown>, fields: string[], kind: string) {
  const unknown = Object.keys(value).find((key) => !fields.includes(key));
  if (unknown !== undefined) {
    throw new Error(`${where}: unknown field ${unknown}. A ${kind} holds ${fields.join(', ')}`);
  }
}

function names<T>(
  where: string,
  raw: unknown,
  kind: string,
  read: (name: string, value: unknown) => T,
) {
  if (raw === undefined) {
    return {};
  }
  if (!isMap(raw)) {
    throw new Error(`${where}: expected a map of ${kind} names`);
  }
  return Object.fromEntries(
    Object.entries(raw).map(([name, value]) => {
      checkName(name, `${where}: ${kind}`);
      return [name, read(name, value)];
    }),
  );
}

function readBinding(where: string, value: unknown): Binding {
  if (typeof value === 'string') {
    return value;
  }
  if (isMap(value) && typeof value.ref === 'string' && Object.keys(value).length === 1) {
    return { ref: value.ref };
  }
  throw new Error(
    `${where}: expected text or {ref: <name>}. A use takes only values known before it runs`,
  );
}

function readUse(where: string, raw: unknown): Use {
  if (!isMap(raw)) {
    throw new Error(`${where}: expected a map with recipe, and optionally with and compose`);
  }
  onlyFields(where, raw, ['recipe', 'with', 'compose'], 'use');
  if (typeof raw.recipe !== 'string') {
    throw new Error(`${where}.recipe: expected the name of a recipe`);
  }
  return {
    recipe: raw.recipe,
    with: names(`${where}.with`, raw.with, 'input', (name, value) =>
      readBinding(`${where}.with.${name}`, value),
    ),
    compose: names(`${where}.compose`, raw.compose, 'addition', (name, value) =>
      readUse(`${where}.compose.${name}`, value),
    ),
  };
}

function readExposure(where: string, raw: unknown): Exposure {
  if (typeof raw === 'string') {
    if (!/^[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+$/u.test(raw)) {
      throw new Error(`${where}: expected <use>.<name>, or {value: <text>, requires: [<step>]}`);
    }
    return { from: raw };
  }
  if (!isMap(raw) || typeof raw.value !== 'string') {
    throw new Error(`${where}: expected <use>.<name>, or a map with value and requires`);
  }
  onlyFields(where, raw, ['value', 'requires'], 'exposed value');
  const requires = raw.requires ?? [];
  if (!Array.isArray(requires) || !requires.every((step) => typeof step === 'string')) {
    throw new Error(`${where}.requires: expected a list of step names`);
  }
  return { value: raw.value, requires };
}

function readDefinition(where: string, raw: unknown): Definition {
  if (!isMap(raw)) {
    throw new Error(`${where}: expected a map with inputs, steps, use and expose`);
  }
  onlyFields(where, raw, ['inputs', 'steps', 'use', 'expose'], 'recipe');
  const inputs = raw.inputs ?? [];
  if (!Array.isArray(inputs) || !inputs.every((input) => typeof input === 'string')) {
    throw new Error(`${where}.inputs: expected a list of input names`);
  }
  for (const input of inputs) {
    checkName(input, `${where}: input`);
  }
  const duplicate = inputs.find((input, index) => inputs.indexOf(input) !== index);
  if (duplicate !== undefined) {
    throw new Error(`${where}: duplicate input ${duplicate}`);
  }
  if (raw.steps === undefined && raw.use === undefined) {
    throw new Error(`${where}: declare its steps, its uses or both`);
  }
  return {
    inputs,
    steps: names(`${where}.steps`, raw.steps, 'step', (name, value) =>
      recipeStepDeclarationOf(`${where}.steps.${name}`, value),
    ),
    use: names(`${where}.use`, raw.use, 'use', (name, value) =>
      readUse(`${where}.use.${name}`, value),
    ),
    expose: names(`${where}.expose`, raw.expose, 'exposed value', (name, value) =>
      readExposure(`${where}.expose.${name}`, value),
    ),
  };
}

/** Read one scope's `recipes.yaml` into the parts that compose across scopes. */
export function addRecipes(parts: RecipeParts, scope: string, raw: unknown) {
  if (!isMap(raw)) {
    throw new Error('expected a map with recipes, use or both');
  }
  onlyFields('recipes.yaml', raw, ['recipes', 'use'], 'recipes.yaml');
  const add = <T>(into: Map<string, Scoped<T>[]>, name: string, value: T) => {
    into.set(name, [...(into.get(name) ?? []), { scope, value }]);
  };
  for (const [name, value] of Object.entries(
    names('recipes', raw.recipes, 'recipe', (recipe, declared) =>
      readDefinition(`recipes.${recipe}`, declared),
    ),
  )) {
    add(parts.definitions, name, value);
  }
  for (const [name, value] of Object.entries(
    names('use', raw.use, 'use', (used, declared) =>
      declared === null ? null : readUse(`use.${used}`, declared),
    ),
  )) {
    add(parts.uses, name, value);
  }
}

const invalid = (at: string, problem: string) =>
  new InvalidFleetFileError(`recipes.yaml: ${at}`, [problem]);
const listed = (items: string[]) => (items.length ? items.join(', ') : 'nothing');
const joined = (prefix: string, name: string) => (prefix ? `${prefix}.${name}` : name);

/** A value that crossed the reference at `at`, which joins the trace of each requirement. */
const crossed = (known: Known, at: string): Known => ({
  text: known.text,
  after: known.after.map(({ step, through }) => ({ step, through: [...through, at] })),
});

/** The first requirement on each step, in order. */
function distinct(requirements: Requirement[]) {
  const first = new Map<string, Requirement>();
  for (const each of requirements) {
    if (!first.has(each.step)) {
      first.set(each.step, each);
    }
  }
  return [...first.values()];
}

/** Places the named uses of one level. A use is placed after the uses it references. */
function placeUses(
  definitions: Definitions,
  uses: Record<string, Use>,
  prefix: string,
  where: string,
  resolve: Resolve,
  stack: string[],
  scopesOf: (name: string) => string[],
  trail: PlacingUse[],
) {
  const placed = new Map<string, Placed>();
  const visiting: string[] = [];
  function visit(name: string): Placed {
    const done = placed.get(name);
    if (done) {
      return done;
    }
    if (visiting.includes(name)) {
      const cycle = [...visiting.slice(visiting.indexOf(name)), name];
      throw invalid(`${where}.${name}`, `reference cycle through ${cycle.join(' → ')}`);
    }
    visiting.push(name);
    const result = placeUse(
      definitions,
      uses[name]!,
      joined(prefix, name),
      `${where}.${name}`,
      resolve,
      refOf,
      stack,
      scopesOf(name),
      trail,
    );
    visiting.pop();
    placed.set(name, result);
    return result;
  }
  function refOf(ref: string, at: string): Known {
    const [name = '', exposed, extra] = ref.split('.');
    if (exposed === undefined || extra !== undefined) {
      throw invalid(at, `a reference here names a use and what it exposes, as <use>.<name>`);
    }
    if (!Object.hasOwn(uses, name)) {
      throw invalid(at, `unknown use ${name}. The uses here are ${listed(Object.keys(uses))}`);
    }
    return crossed(exposedValue(visit(name), uses[name]!.recipe, exposed, at), at);
  }
  for (const name of Object.keys(uses).toSorted()) {
    visit(name);
  }
  return { placed, refOf };
}

function exposedValue(placed: Placed, recipe: string, name: string, at: string): Known {
  const known = placed.exposes.get(name);
  if (!known) {
    throw invalid(
      at,
      `recipe ${recipe} exposes no ${name}. It exposes ${listed([...placed.exposes.keys()])}`,
    );
  }
  return known;
}

/**
 * Places one use's recipe under `prefix`, then each addition, which can take what it exposes.
 * `scopes` declared the use, and `trail` holds the uses that enclose it.
 */
function placeUse(
  definitions: Definitions,
  use: Use,
  prefix: string,
  where: string,
  resolve: Resolve,
  refOf: RefOf,
  stack: string[],
  scopes: string[],
  trail: PlacingUse[],
): Placed {
  const selected = definitions.get(use.recipe);
  if (!selected) {
    throw invalid(
      `${where}.recipe`,
      `unknown recipe ${use.recipe}. Declare it under recipes in a recipes.yaml`,
    );
  }
  if (stack.includes(use.recipe)) {
    throw invalid(where, `recursive use: ${[...stack, use.recipe].join(' → ')}`);
  }
  const recipe = selected.value;
  const bind = (value: Binding, at: string) =>
    typeof value === 'string' ? resolve(value, at) : refOf(value.ref, at);
  const inputs = bindInputs(use.recipe, recipe, use.with, `${where}.with`, bind);
  const placing = [
    ...trail,
    { at: where, scopes, recipe: use.recipe, recipeScopes: selected.scopes },
  ];
  const base = placeRecipe(
    definitions,
    use.recipe,
    selected,
    prefix,
    inputs,
    [...stack, use.recipe],
    placing,
  );
  const steps = [...base.steps];
  const placements = new Map(base.placements);
  for (const [name, addition] of Object.entries(use.compose)) {
    const at = `${where}.compose.${name}`;
    for (const [kind, taken] of [
      ['step', recipe.steps],
      ['use', recipe.use],
    ] as const) {
      if (Object.hasOwn(taken, name)) {
        throw invalid(at, `${name} is also a ${kind} of recipe ${use.recipe}. Rename the addition`);
      }
    }
    // An addition takes what this use exposes, by its bare name. It is declared with the use.
    const exposedBy = (ref: string, refAt: string) =>
      crossed(exposedValue(base, use.recipe, ref, refAt), refAt);
    const added = placeUse(
      definitions,
      addition,
      `${prefix}.${name}`,
      at,
      resolve,
      exposedBy,
      stack,
      scopes,
      placing,
    );
    steps.push(...added.steps);
    for (const [step, placement] of added.placements) {
      placements.set(step, placement);
    }
  }
  return { steps, placements, exposes: base.exposes };
}

function bindInputs(
  name: string,
  recipe: Definition,
  bindings: Record<string, Binding>,
  where: string,
  bind: (value: Binding, at: string) => Known,
) {
  const inputs = new Map<string, Known>();
  for (const [input, value] of Object.entries(bindings)) {
    if (!recipe.inputs.includes(input)) {
      throw invalid(
        `${where}.${input}`,
        `recipe ${name} has no input ${input}. Its inputs are ${listed(recipe.inputs)}`,
      );
    }
    inputs.set(input, bind(value, `${where}.${input}`));
  }
  const missing = recipe.inputs.find((input) => !inputs.has(input));
  if (missing !== undefined) {
    throw invalid(where, `missing input ${missing} of recipe ${name}`);
  }
  return inputs;
}

/**
 * Places a recipe's own uses and steps under `prefix`, with known values for its inputs. Its own
 * uses are declared in the scopes its definition came from.
 */
function placeRecipe(
  definitions: Definitions,
  name: string,
  selected: Selected<Definition>,
  prefix: string,
  inputs: ReadonlyMap<string, Known>,
  stack: string[],
  trail: PlacingUse[],
): Placed {
  const recipe = selected.value;
  const where = `recipes.${name}`;
  // A recipe's text names only its own inputs. The fleet's variables reach it through a use.
  const resolve: Resolve = (text, at) => {
    const after: Requirement[] = [];
    const value = substituteWith(
      text,
      (input) => {
        const known = inputs.get(input);
        after.push(...(known?.after ?? []));
        return known?.text;
      },
      `recipes.yaml: ${at}`,
      (input, token) =>
        `unknown input ${input}. Declare it in ${where}.inputs, or escape the reference as $${token}`,
    );
    return { text: String(value), after };
  };
  for (const use of Object.keys(recipe.use)) {
    if (Object.hasOwn(recipe.steps, use)) {
      throw invalid(
        `${where}.use.${use}`,
        `${use} is also a step of recipe ${name}. Rename one of them`,
      );
    }
  }
  const { placed, refOf } = placeUses(
    definitions,
    recipe.use,
    prefix,
    `${where}.use`,
    resolve,
    stack,
    () => selected.scopes,
    trail,
  );
  const steps = [...placed.values()].flatMap((use) => use.steps);
  const placements = new Map([...placed.values()].flatMap((use) => [...use.placements]));
  for (const [step, declaration] of Object.entries(recipe.steps)) {
    const at = `${where}.steps.${step}`;
    const after: Requirement[] = [];
    const outputs: Requirement[] = [];
    const environment = Object.fromEntries(
      Object.entries(declaration.inputs).map(([key, input]) => {
        if (typeof input === 'string' || 'ref' in input) {
          const known =
            typeof input === 'string'
              ? resolve(input, `${at}.inputs.${key}`)
              : refOf(input.ref, `${at}.inputs.${key}`);
          after.push(...known.after);
          return [key, known.text];
        }
        if (!Object.hasOwn(recipe.steps, input.step)) {
          throw invalid(`${at}.inputs.${key}`, `${input.step} is not a step of recipe ${name}`);
        }
        const producer = `${prefix}.${input.step}`;
        outputs.push({ step: producer, through: [`${at}.inputs.${key}`] });
        return [key, { step: producer, output: input.output }];
      }),
    );
    // Output bindings already order the run. Only recipe references need extra prerequisites.
    const prerequisites = distinct(after).map((each) => each.step);
    steps.push(
      scriptStep(`recipes.yaml: ${at}`, {
        ...declaration,
        name: `${prefix}.${step}`,
        inputs: environment,
        ...(prerequisites.length ? { prerequisites } : {}),
      }),
    );
    placements.set(`${prefix}.${step}`, {
      uses: trail,
      at,
      requires: distinct([...outputs, ...after]),
    });
  }
  const exposes = new Map<string, Known>();
  for (const [exposed, value] of Object.entries(recipe.expose)) {
    const at = `${where}.expose.${exposed}`;
    if ('from' in value) {
      exposes.set(exposed, refOf(value.from, at));
      continue;
    }
    for (const step of value.requires) {
      if (!Object.hasOwn(recipe.steps, step)) {
        throw invalid(`${at}.requires`, `${step} is not a step of recipe ${name}`);
      }
      if (recipe.steps[step]!.state === 'absent') {
        throw invalid(`${at}.requires`, `exposed value requires step ${step}, which is absent`);
      }
    }
    const known = crossed(resolve(value.value, `${at}.value`), at);
    exposes.set(exposed, {
      text: known.text,
      after: distinct([
        ...known.after,
        ...value.requires.map((step) => ({ step: `${prefix}.${step}`, through: [at] })),
      ]),
    });
  }
  return { steps, placements, exposes };
}

const byName = (steps: Script[]) => new Map(steps.map((step) => [step.name, step]));

/** The effective value among `parts` and the scopes it came from, which `origins` also records. */
function selectScoped<T>(parts: Scoped<T>[], path: ValuePath, origins: Origin[]): Selected<T> {
  const found: Origin[] = [];
  const value = selectValue(parts, path, found);
  origins.push(...found);
  return { value, scopes: found[0]?.scopes ?? [] };
}

/**
 * Check every effective recipe on its own, then place the Node's uses as ordinary script steps,
 * named by use, nested use or addition, and step, such as `api.source.clone`. Each placed step
 * has a placement that says which uses and scopes placed it and why it waits.
 */
export function composeRecipes(parts: RecipeParts, variables: Variables, origins: Origin[]) {
  const definitions = new Map(
    [...parts.definitions.keys()]
      .toSorted()
      .map((name) => [
        name,
        selectScoped(parts.definitions.get(name)!, ['recipes', 'recipes', name], origins),
      ]),
  );
  // A recipe no Node uses is still checked, with an empty value for each input.
  for (const [name, selected] of definitions) {
    const blank = new Map(selected.value.inputs.map((input) => [input, { text: '', after: [] }]));
    const placed = placeRecipe(definitions, name, selected, `recipes.${name}`, blank, [name], []);
    const steps = byName(placed.steps);
    orderScripts(steps, new Map([...steps.keys()].map((step) => [step, 'recipes.yaml'])));
  }
  const uses: Record<string, Use> = {};
  const scopes = new Map<string, string[]>();
  for (const name of [...parts.uses.keys()].toSorted()) {
    const selected = selectScoped(parts.uses.get(name)!, ['recipes', 'use', name], origins);
    if (selected.value !== null) {
      uses[name] = selected.value;
      scopes.set(name, selected.scopes);
    }
  }
  const resolve: Resolve = (text, at) => ({
    text: substituteText(text, variables, `recipes.yaml: ${at}`),
    after: [],
  });
  const { placed } = placeUses(
    definitions,
    uses,
    '',
    'use',
    resolve,
    [],
    (name) => scopes.get(name) ?? [],
    [],
  );
  return {
    steps: byName([...placed.values()].flatMap((use) => use.steps)),
    placements: new Map([...placed.values()].flatMap((use) => [...use.placements])),
  };
}
