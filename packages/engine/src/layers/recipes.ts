import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { isTable } from '../capture/home.js';
import { declaredPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';
import { jobName, jobSchema } from '../jobs/schema.js';
import type { Job } from '../jobs/schema.js';
import { packageKey } from '../packages/schema.js';
import { declaredKey, keyFields } from '../settings/schema.js';
import type { DeclaredKey } from '../settings/schema.js';
import { fileMode, linkTarget } from './files.js';
import type { FileEntry } from './files.js';
import { packageItem } from './packages.js';
import type { DeclaredPackage } from './packages.js';
import { orderScripts, recipeStepDeclarationOf, scriptStep } from './scripts.js';
import type { RecipeStepDeclaration, Script } from './scripts.js';
import { checkName, isMap, placedIn, selectValue } from './values.js';
import type { Origin, Scoped, ValuePath } from './values.js';
import { substituteText, substituteWith } from './variables.js';
import type { Variables } from './variables.js';

// `recipes.yaml` declares named recipes and the uses that place them. The Hub expands every use
// into ordinary script steps, files, links and shared settings before planning, so each
// declaration's targets and the steps it waits for are known before anything runs. A reference passes a known value and the steps that must
// succeed first. It never passes ownership: only the step that declares a target manages it.

/** A use's value for one input: known text, or a reference to a value another use exposes. */
type Binding = string | { ref: string };
/** `state: absent` removes what the use places. Left out, the use is present. */
type Use = {
  recipe: string;
  with: Record<string, Binding>;
  compose: Record<string, Use>;
  state?: 'present' | 'absent';
};
/** A value a recipe exposes to its callers, or the name of one its own use exposes. */
type Exposure = { value: string; requires: string[] } | { from: string };
/** A file a recipe declares, as in `files.yaml`, with its content written inline. */
type NativeFile = { content: string; mode?: number } | { link: string } | { state: 'absent' };
/** A shared setting a recipe declares, as in `keys.yaml`. Its path is text that names inputs. */
type NativeKey = Omit<DeclaredKey, 'path' | 'value'> & { path: string; value: unknown };
/** A package a recipe declares, as an item in `packages.yaml`. Its `name` and `version` are text. */
type NativePackage = Record<string, unknown>;
// A job's `command`, each of `args` and `log` are text that names inputs, checked as `jobs.yaml`
// checks them once a use resolves it. Every other field is literal and checked as `jobs.yaml` does.
const nativeJob = z.strictObject({
  ...jobSchema.shape,
  command: z.string(),
  args: z.array(z.string()).optional(),
  log: z.string(),
});
/** A scheduled job a recipe declares, as in `jobs.yaml`, with its text not yet resolved. */
type NativeJob = z.output<typeof nativeJob>;
type Definition = {
  inputs: string[];
  steps: Record<string, RecipeStepDeclaration>;
  use: Record<string, Use>;
  expose: Record<string, Exposure>;
  /** By destination text, which names the recipe's inputs. */
  files: Record<string, NativeFile>;
  keys: Record<string, NativeKey>;
  /** By recipe-local name. */
  packages: Record<string, NativePackage>;
  /** By the job's name on the Node, which is text that names the recipe's inputs. */
  jobs: Record<string, NativeJob>;
};
export type RecipeParts = {
  definitions: Map<string, Scoped<Definition>[]>;
  /** The Node's own uses. `null` withdraws one. */
  uses: Map<string, Scoped<Use | null>[]>;
};

/**
 * A placed declaration that must succeed first, and the references that carried that requirement,
 * the producer's first. A step is named as the Hub places it. `kind` marks the others: a package
 * by its key on the Node, such as `mise:node`, a file or link by its destination, such as
 * `~/bin/report`, and a key by its name as the Hub places it. Each reference names a place in
 * `recipes.yaml`, such as `use.api.compose.editor.with.directory`.
 */
export type Requirement = { step: string; through: string[]; kind?: RequirementKind };
export type RequirementKind = 'package' | 'file' | 'link' | 'key';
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

/** A file, link or removal a use places, at its normalized destination under `~/`. */
export type PlacedFile = { entry: FileEntry; content?: string; placement: Placement };
/** A shared setting a use places, named by its uses and its name. */
export type PlacedKey = { key: DeclaredKey; placement: Placement };
/** A scheduled job a use places, by its name on the Node. */
export type PlacedJob = { job: Job; placement: Placement };
/** A use's file, setting or package with its text resolved, before it is checked. */
type Native<T> = { name: string; value: T; placement: Placement };
/** A package with its text resolved. Whether it is a valid item is checked only for a placed use. */
type ResolvedPackage = z.ZodSafeParseResult<DeclaredPackage>;
/** A package every use and scope declares identically, with each place that declares it. */
export type PlacedPackage = {
  item: DeclaredPackage;
  placements: Placement[];
  /** The same places as text for a message, such as `use.api at recipes.runtime.packages.node`. */
  sources: string[];
};

/** A value known when the Hub plans, and the placed steps that must succeed before it holds. */
type Known = { text: string; after: Requirement[] };
type Placed = {
  steps: Script[];
  placements: Map<string, Placement>;
  exposes: Map<string, Known>;
  files: Native<NativeFile>[];
  keys: Native<NativeKey>[];
  packages: Native<ResolvedPackage>[];
  jobs: Native<NativeJob>[];
};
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

/**
 * Reads one use. Only a use in the Fleet's own `use`, and its additions, take `state`: a use inside
 * a recipe's definition is part of that recipe in every use, so its callers decide its absence.
 */
function readUse(where: string, raw: unknown, takesState: boolean): Use {
  if (!isMap(raw)) {
    throw new Error(
      `${where}: expected a map with recipe, and optionally with, compose${takesState ? ' and state' : ''}`,
    );
  }
  onlyFields(where, raw, ['recipe', 'with', 'compose', ...(takesState ? ['state'] : [])], 'use');
  if (typeof raw.recipe !== 'string') {
    throw new Error(`${where}.recipe: expected the name of a recipe`);
  }
  if (raw.state !== undefined && raw.state !== 'present' && raw.state !== 'absent') {
    throw new Error(`${where}.state: expected present or absent`);
  }
  return {
    ...(raw.state === undefined ? {} : { state: raw.state }),
    recipe: raw.recipe,
    with: names(`${where}.with`, raw.with, 'input', (name, value) =>
      readBinding(`${where}.with.${name}`, value),
    ),
    compose: names(`${where}.compose`, raw.compose, 'addition', (name, value) =>
      readUse(`${where}.compose.${name}`, value, takesState),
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

const nativeFile = z.union([
  z.strictObject({ content: z.string(), mode: z.string().optional() }),
  z.strictObject({ link: z.string() }),
  z.strictObject({ state: z.literal('absent') }),
]);

function readFile(where: string, raw: unknown): NativeFile {
  if (isMap(raw) && Object.hasOwn(raw, 'template')) {
    throw new Error(
      `${where}: template has no meaning in a recipe. Pass the value through an input and name it with \${<input>} in content`,
    );
  }
  const parsed = nativeFile.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${where}: expected content with an optional mode (quoted octal), a link path, or state: absent`,
    );
  }
  const file = parsed.data;
  if ('content' in file && file.mode !== undefined) {
    return { content: file.content, mode: fileMode(`${where}.mode`, file.mode) };
  }
  return 'content' in file ? { content: file.content } : file;
}

// The path is text until the use's inputs are known. The rest is checked as `keys.yaml` checks it.
const nativeKey = keyFields
  .extend({ path: z.string() })
  .refine(({ hold, value }) => hold !== 'contain' || Array.isArray(value) || isTable(value), {
    message: 'contain needs a map or list',
  });

function readKey(where: string, raw: unknown): NativeKey {
  const parsed = nativeKey.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${where}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'key'} ${i.message}`).join(', ')}. A key holds path, format, key, hold and value`,
    );
  }
  return parsed.data;
}

const packageFields = [
  'manager',
  'name',
  'version',
  'state',
  'options',
  'autoUpdate',
  'changesNetwork',
];

// The name and version are text until the use's inputs are known, so a recipe checks only the
// shape here. A placed use checks the item as `packages.yaml` checks it.
function readPackage(where: string, raw: unknown): NativePackage {
  if (!isMap(raw) || typeof raw.manager !== 'string' || typeof raw.name !== 'string') {
    throw new Error(`${where}: expected a package item with a manager and a name`);
  }
  onlyFields(where, raw, packageFields, 'package');
  return raw;
}

function readJob(where: string, raw: unknown): NativeJob {
  const parsed = nativeJob.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `${where}: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'job'} ${i.message}`).join(', ')}. A job holds command, args, log, schedule, account, availability and catchUp`,
    );
  }
  return parsed.data;
}

function readNatives<T>(where: string, raw: unknown, read: (at: string, value: unknown) => T) {
  if (raw === undefined) {
    return {};
  }
  if (!isMap(raw)) {
    throw new Error(`${where}: expected a map`);
  }
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [key, read(`${where}.${key}`, value)]),
  );
}

function readDefinition(where: string, raw: unknown): Definition {
  if (!isMap(raw)) {
    throw new Error(
      `${where}: expected a map with inputs, steps, use, expose, files, keys, packages and jobs`,
    );
  }
  onlyFields(
    where,
    raw,
    ['inputs', 'steps', 'use', 'expose', 'files', 'keys', 'packages', 'jobs'],
    'recipe',
  );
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
  if (
    [raw.steps, raw.use, raw.files, raw.keys, raw.packages, raw.jobs].every(
      (part) => part === undefined,
    )
  ) {
    throw new Error(`${where}: declare its steps, uses, files, keys, packages or jobs`);
  }
  return {
    inputs,
    steps: names(`${where}.steps`, raw.steps, 'step', (name, value) =>
      recipeStepDeclarationOf(`${where}.steps.${name}`, value),
    ),
    use: names(`${where}.use`, raw.use, 'use', (name, value) =>
      readUse(`${where}.use.${name}`, value, false),
    ),
    expose: names(`${where}.expose`, raw.expose, 'exposed value', (name, value) =>
      readExposure(`${where}.expose.${name}`, value),
    ),
    files: readNatives(`${where}.files`, raw.files, readFile),
    keys: names(`${where}.keys`, raw.keys, 'key', (name, value) =>
      readKey(`${where}.keys.${name}`, value),
    ),
    packages: names(`${where}.packages`, raw.packages, 'package', (name, value) =>
      readPackage(`${where}.packages.${name}`, value),
    ),
    jobs: readNatives(`${where}.jobs`, raw.jobs, readJob),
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
      declared === null ? null : readUse(`use.${used}`, declared, true),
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
  after: known.after.map((each) => ({ ...each, through: [...each.through, at] })),
});

/** The first requirement on each step or package, in order. */
function distinct(requirements: Requirement[]) {
  const first = new Map<string, Requirement>();
  for (const each of requirements) {
    const key = `${each.kind ?? 'step'}:${each.step}`;
    if (!first.has(key)) {
      first.set(key, each);
    }
  }
  return [...first.values()];
}

/** The names of the requirements of one kind. */
const namesOf = (requirements: Requirement[], kind: 'step' | 'package') =>
  distinct(requirements)
    .filter((each) => (each.kind ?? 'step') === kind)
    .map((each) => each.step);

/** What names a requirable declaration in its recipe, as the Hub places it. */
type RequirementContext = {
  at: string;
  /** The step and key names of this use start with this. */
  prefix: string;
  packageKeys: ReadonlyMap<string, string>;
  /** The destination a file declared under this text has on the Node. */
  destination: (text: string) => string;
};

/**
 * The kinds of declaration an exposed value can require, each with the recipe's declarations of
 * that kind. A name finds one: step, package and key names share one set, and a file is named by
 * its destination as the recipe writes it, which no other name can equal. Another kind of
 * declaration that can be waited for needs one more entry here.
 */
const requirable = [
  {
    kind: 'step',
    declared: (recipe: Definition): Record<string, object> => recipe.steps,
    requirement: (name: string, _declaration: object, ctx: RequirementContext): Requirement => ({
      step: `${ctx.prefix}.${name}`,
      through: [ctx.at],
    }),
  },
  {
    kind: 'package',
    declared: (recipe: Definition): Record<string, object> => recipe.packages,
    requirement: (name: string, _declaration: object, ctx: RequirementContext): Requirement => ({
      step: ctx.packageKeys.get(name)!,
      through: [ctx.at],
      kind: 'package',
    }),
  },
  {
    kind: 'file',
    declared: (recipe: Definition): Record<string, object> => recipe.files,
    requirement: (
      destination: string,
      declaration: object,
      ctx: RequirementContext,
    ): Requirement => ({
      step: ctx.destination(destination),
      through: [ctx.at],
      kind: 'link' in declaration ? 'link' : 'file',
    }),
  },
  {
    kind: 'key',
    declared: (recipe: Definition): Record<string, object> => recipe.keys,
    requirement: (name: string, _declaration: object, ctx: RequirementContext): Requirement => ({
      step: `${ctx.prefix}.${name}`,
      through: [ctx.at],
      kind: 'key',
    }),
  },
] as const;

/** The kinds of declaration of a recipe that share its namespace, with their names. */
const declarations = (recipe: Definition) =>
  [
    ['step', recipe.steps],
    ['package', recipe.packages],
    ['key', recipe.keys],
    ['use', recipe.use],
  ] as const;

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
  absentFrom?: string,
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
      absentFrom,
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
 * `scopes` declared the use, and `trail` holds the uses that enclose it. `absentFrom` names the
 * enclosing use declared absent, if any: everything a use places within it is absent too.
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
  inheritedAbsence?: string,
): Placed {
  if (inheritedAbsence !== undefined && use.state === 'present') {
    throw invalid(
      `${where}.state`,
      `${inheritedAbsence} is absent, so everything it places is removed, consumers first. Leave out state here, or move this use out of ${inheritedAbsence}`,
    );
  }
  const absentFrom = inheritedAbsence ?? (use.state === 'absent' ? where : undefined);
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
    absentFrom,
  );
  const steps = [...base.steps];
  const placements = new Map(base.placements);
  const files = [...base.files];
  const keys = [...base.keys];
  const packages = [...base.packages];
  const jobs = [...base.jobs];
  for (const [name, addition] of Object.entries(use.compose)) {
    const at = `${where}.compose.${name}`;
    for (const [kind, taken] of declarations(recipe)) {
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
      absentFrom,
    );
    steps.push(...added.steps);
    for (const [step, placement] of added.placements) {
      placements.set(step, placement);
    }
    files.push(...added.files);
    keys.push(...added.keys);
    packages.push(...added.packages);
    jobs.push(...added.jobs);
  }
  return { steps, placements, exposes: base.exposes, files, keys, packages, jobs };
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
  absentFrom?: string,
): Placed {
  const recipe = selected.value;
  const where = `recipes.${name}`;
  // `null` withdraws a use. An addition takes no `null`, so deleting it is its withdrawal.
  const withdrawal = absentFrom?.includes('.compose.')
    ? 'delete the addition from compose'
    : 'withdraw the use with null';
  // An absent use removes only steps: each native kind has its own removal rules.
  if (absentFrom !== undefined) {
    for (const [kind, declared] of [
      ['file', recipe.files],
      ['key', recipe.keys],
      ['package', recipe.packages],
      ['job', recipe.jobs],
    ] as const) {
      const first = Object.keys(declared)[0];
      if (first !== undefined) {
        throw invalid(
          absentFrom,
          `the use is absent, and recipe ${name} declares ${kind} ${first}, which an absent use cannot remove. An absent use removes only script steps. Instead, ${withdrawal}. That removes its jobs on the next operator apply, and each setting value the Agent added and can still verify. Its files, links, packages and what its steps made stay in place. To remove a file, link or package too, declare it with state: absent in files.yaml or packages.yaml`,
        );
      }
    }
  }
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
  // A step, package, key and use of one recipe share a namespace, as additions do.
  const taken = declarations(recipe);
  for (const [index, [kind, declared]] of taken.entries()) {
    for (const each of Object.keys(declared)) {
      const earlier = taken.slice(0, index).find(([, other]) => Object.hasOwn(other, each));
      if (earlier) {
        const section = { step: 'steps', package: 'packages', key: 'keys', use: 'use' }[kind];
        throw invalid(
          `${where}.${section}.${each}`,
          `${each} is also a ${earlier[0]} of recipe ${name}. Rename one of them`,
        );
      }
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
    absentFrom,
  );
  const steps = [...placed.values()].flatMap((use) => use.steps);
  const placements = new Map([...placed.values()].flatMap((use) => [...use.placements]));
  const files = [...placed.values()].flatMap((use) => use.files);
  const keys = [...placed.values()].flatMap((use) => use.keys);
  const packages = [...placed.values()].flatMap((use) => use.packages);
  const jobs = [...placed.values()].flatMap((use) => use.jobs);
  // A file, key, job or step waits for what the references in its text require.
  const native = (at: string) => {
    const after: Requirement[] = [];
    const text = (value: string, field: string) => {
      const known = resolve(value, field);
      after.push(...known.after);
      return known.text;
    };
    return { text, placement: () => ({ uses: trail, at, requires: distinct(after) }) };
  };
  for (const [destination, declaration] of Object.entries(recipe.files)) {
    const at = `${where}.files.${destination}`;
    const { text, placement } = native(at);
    const path = text(destination, at);
    const value =
      'content' in declaration
        ? { ...declaration, content: text(declaration.content, `${at}.content`) }
        : 'link' in declaration
          ? { link: text(declaration.link, `${at}.link`) }
          : declaration;
    files.push({ name: path, value, placement: placement() });
  }
  for (const [key, declaration] of Object.entries(recipe.keys)) {
    const at = `${where}.keys.${key}`;
    const { text, placement } = native(at);
    const value = {
      ...declaration,
      path: text(declaration.path, `${at}.path`),
      value: resolveLeaves(declaration.value, (leaf) => text(leaf, `${at}.value`)),
    };
    keys.push({ name: `${prefix}.${key}`, value, placement: placement() });
  }
  for (const [key, declaration] of Object.entries(recipe.jobs)) {
    const at = `${where}.jobs.${key}`;
    const { text, placement } = native(at);
    const jobId = text(key, at);
    const value: NativeJob = {
      ...declaration,
      command: text(declaration.command, `${at}.command`),
      ...(declaration.args
        ? { args: declaration.args.map((arg, index) => text(arg, `${at}.args.${index}`)) }
        : {}),
      log: text(declaration.log, `${at}.log`),
    };
    jobs.push({ name: jobId, value, placement: placement() });
  }
  // The key a package has on the Node, by its name in this recipe, for what requires it.
  const packageKeys = new Map<string, string>();
  for (const [local, declaration] of Object.entries(recipe.packages)) {
    const at = `${where}.packages.${local}`;
    const { text, placement } = native(at);
    const raw: Record<string, unknown> = {
      ...declaration,
      name: text(String(declaration.name), `${at}.name`),
      ...(typeof declaration.version === 'string'
        ? { version: text(declaration.version, `${at}.version`) }
        : {}),
    };
    const value = packageItem.safeParse(raw);
    const trace = placement();
    if (trace.requires.length) {
      throw invalid(
        at,
        `a package waits for nothing, and its text names an input bound to a reference that waits for ${trace.requires.map(({ step }) => step).join(', ')}. Name no such input in a package`,
      );
    }
    packageKeys.set(
      local,
      value.success ? packageKey(value.data) : `${String(raw.manager)}:${String(raw.name)}`,
    );
    packages.push({ name: packageKeys.get(local)!, value, placement: trace });
  }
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
    const prerequisites = namesOf(after, 'step');
    const packagePrerequisites = namesOf(after, 'package');
    const nativePrerequisites = distinct(after).flatMap((each) =>
      each.kind === 'file' || each.kind === 'link' || each.kind === 'key'
        ? [{ step: each.step, kind: each.kind }]
        : [],
    );
    if (absentFrom !== undefined && declaration.down === undefined) {
      throw invalid(
        absentFrom,
        `the use is absent, and step ${step} of recipe ${name} has no down. Give the step a down, or ${withdrawal} to leave its resources in place`,
      );
    }
    steps.push(
      scriptStep(`recipes.yaml: ${at}`, {
        ...declaration,
        ...(absentFrom === undefined ? {} : { state: 'absent' }),
        name: `${prefix}.${step}`,
        inputs: environment,
        ...(prerequisites.length ? { prerequisites } : {}),
        ...(packagePrerequisites.length ? { packagePrerequisites } : {}),
        ...(nativePrerequisites.length ? { nativePrerequisites } : {}),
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
    const context: RequirementContext = {
      at,
      prefix,
      packageKeys,
      destination: (text) => {
        const resolved = resolve(text, `${at}.requires`).text;
        try {
          return declaredPath(resolved);
        } catch {
          return resolved;
        }
      },
    };
    const required = value.requires.map((each): Requirement => {
      const found = requirable.find(({ declared }) => Object.hasOwn(declared(recipe), each));
      if (!found) {
        throw invalid(
          `${at}.requires`,
          `${each} is not a step of recipe ${name}. Name a step, package, key, file or link of the recipe: ${listed([...Object.keys(recipe.steps), ...Object.keys(recipe.packages), ...Object.keys(recipe.keys), ...Object.keys(recipe.files).filter((destination) => !('state' in recipe.files[destination]!))])}`,
        );
      }
      const declaration = found.declared(recipe)[each]!;
      // A step's removal waits for its consumers' removals. Nothing plans that order for a package
      // or a file, so neither can be required once it is absent.
      if (found.kind !== 'step' && 'state' in declaration && declaration.state === 'absent') {
        throw invalid(
          `${at}.requires`,
          `exposed value requires ${found.kind} ${each}, which is absent`,
        );
      }
      return found.requirement(each, declaration, context);
    });
    const known = crossed(resolve(value.value, `${at}.value`), at);
    exposes.set(exposed, { text: known.text, after: distinct([...known.after, ...required]) });
  }
  return { steps, placements, exposes, files, keys, packages, jobs };
}

/** A setting's value with `text` applied to each string in it. Map keys stay as written. */
function resolveLeaves(value: unknown, text: (leaf: string) => string): unknown {
  if (typeof value === 'string') {
    return text(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => resolveLeaves(item, text));
  }
  if (isMap(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveLeaves(item, text)]),
    );
  }
  return value;
}

/** The use that placed a declaration and the declaration itself, for a message. */
export const placedAt = ({ uses, at }: Placement) =>
  uses.length ? `${uses.at(-1)!.at} at ${at}` : at;

/** A destination under `~/`, or a refusal naming the use and the declaration. */
function homePath(path: string, source: string, what: string) {
  let normalized: string;
  try {
    normalized = declaredPath(path);
  } catch (error) {
    throw new InvalidFleetFileError(source, [
      error instanceof Error ? error.message : String(error),
    ]);
  }
  if (!normalized.startsWith('~/')) {
    throw new InvalidFleetFileError(source, [`${what} ${JSON.stringify(path)} must be under ~/`]);
  }
  return normalized;
}

/** Check the paths of the files and keys the Node's uses place, and name each placed one once. */
function checkNatives(files: Native<NativeFile>[], keys: Native<NativeKey>[]) {
  const placedFiles = new Map<string, PlacedFile>();
  for (const { name, value, placement } of files) {
    const source = `recipes.yaml: ${placedAt(placement)}`;
    const path = homePath(name, source, 'the destination');
    const prior = placedFiles.get(path);
    if (prior) {
      throw new InvalidFleetFileError('recipes.yaml', [
        `${path} is declared by ${placedAt(prior.placement)} and by ${placedAt(placement)}. Declare it once`,
      ]);
    }
    let entry: FileEntry;
    if ('link' in value) {
      try {
        entry = { link: linkTarget(path, value.link) };
      } catch (error) {
        throw new InvalidFleetFileError(`${source}.link`, [
          error instanceof Error ? error.message : String(error),
        ]);
      }
    } else if ('state' in value) {
      entry = value;
    } else {
      entry = value.mode === undefined ? {} : { mode: value.mode };
    }
    placedFiles.set(path, {
      entry,
      ...('content' in value ? { content: value.content } : {}),
      placement,
    });
  }
  const placedKeys = new Map<string, PlacedKey>();
  for (const { name, value, placement } of keys) {
    const source = `recipes.yaml: ${placedAt(placement)}`;
    const key = declaredKey.safeParse({ ...value, path: homePath(value.path, source, 'the path') });
    if (!key.success) {
      throw new InvalidFleetFileError(
        source,
        key.error.issues.map((issue) => issue.message),
      );
    }
    placedKeys.set(name, { key: key.data, placement });
  }
  return { files: placedFiles, keys: placedKeys };
}

/**
 * Checks each package the Node's uses place as `packages.yaml` checks an item. Two uses that
 * declare one package identically place it once, and name both. Any difference is refused.
 */
function checkPackages(packages: Native<ResolvedPackage>[]) {
  const placed = new Map<string, PlacedPackage>();
  for (const { name, value, placement } of packages) {
    const source = placedAt(placement);
    if (!value.success) {
      throw new InvalidFleetFileError(
        `recipes.yaml: ${source}`,
        value.error.issues.map(
          (issue) => `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${issue.message}`,
        ),
      );
    }
    const prior = placed.get(name);
    if (prior === undefined) {
      placed.set(name, { item: value.data, placements: [placement], sources: [source] });
    } else if (isDeepStrictEqual(prior.item, value.data)) {
      prior.placements.push(placement);
      prior.sources.push(source);
    } else {
      throw new InvalidFleetFileError('recipes.yaml', [
        `package ${name} is declared differently by ${prior.sources.join(' and ')} and by ${source}. Declare it the same way, or in one place`,
      ]);
    }
  }
  return placed;
}

const jobProblems: Record<string, string> = {
  command: 'command must be an absolute path with no ~, . or .. segments',
  log: 'log must be a path with no . or .. segments, under ~/ or absolute',
};

/**
 * Checks each job the Node's uses place as `jobs.yaml` checks one, once its text is resolved, and
 * names each placed one once. The job's name has the rule of a name in `jobs.yaml`.
 */
function checkJobs(jobs: Native<NativeJob>[]) {
  const placed = new Map<string, PlacedJob>();
  for (const { name, value, placement } of jobs) {
    const source = `recipes.yaml: ${placedAt(placement)}`;
    if (!jobName.safeParse(name).success) {
      throw new InvalidFleetFileError(source, [
        `the job name ${JSON.stringify(name)} must start with a lowercase letter and hold at most 48 lowercase letters, digits and hyphens`,
      ]);
    }
    const job = jobSchema.safeParse(value);
    if (!job.success) {
      throw new InvalidFleetFileError(
        source,
        job.error.issues.map((issue) => {
          const field = String(issue.path[0] ?? '');
          return `${issue.path.length ? `${issue.path.join('.')}: ` : ''}${jobProblems[field] ?? issue.message}`;
        }),
      );
    }
    const prior = placed.get(name);
    if (prior) {
      throw new InvalidFleetFileError('recipes.yaml', [
        `job ${name} is declared by ${placedAt(prior.placement)} and by ${placedAt(placement)}. Name each job once`,
      ]);
    }
    placed.set(name, { job: job.data, placement });
  }
  return placed;
}

const byName = (steps: Script[]) => new Map(steps.map((step) => [step.name, step]));

/**
 * Refuses removal of a step while a present declaration still waits for it through a reference.
 * Only explicit absence removes a target, and an absent consumer is removed first. A file, link,
 * key or job has no absence a use can request, so it cannot wait for an absent step at all.
 */
function checkRemovals(placed: Omit<Placed, 'exposes'>) {
  const steps = byName(placed.steps);
  const problems: string[] = [];
  const refuse = (consumer: string, source: Placement, owner: string, advice: string) => {
    const step = steps.get(owner)!;
    const ownerSource = placed.placements.get(step.name);
    problems.push(
      `${consumer}, placed by ${placedIn(source)}, waits for step ${owner}${ownerSource ? `, placed by ${placedIn(ownerSource)}` : ''}, which is absent. A target is removed only when nothing present still requires it: ${advice}, or keep ${owner} present`,
    );
  };
  for (const step of placed.steps) {
    if (step.state === 'absent') {
      continue;
    }
    for (const owner of step.prerequisites ?? []) {
      if (steps.get(owner)?.state === 'absent') {
        refuse(
          `step ${step.name}`,
          placed.placements.get(step.name)!,
          owner,
          `declare ${step.name} absent too, so it is removed first`,
        );
      }
    }
  }
  const natives = [
    ...placed.files.map((file) => ({
      label: `${'link' in file.value ? 'link' : 'state' in file.value ? 'removal' : 'file'} ${file.name}`,
      placement: file.placement,
    })),
    ...placed.keys.map((key) => ({ label: `key ${key.name}`, placement: key.placement })),
    ...placed.jobs.map((job) => ({ label: `job ${job.name}`, placement: job.placement })),
  ];
  for (const { label, placement } of natives) {
    for (const required of placement.requires) {
      if (required.kind === undefined && steps.get(required.step)?.state === 'absent') {
        refuse(label, placement, required.step, `withdraw the use that places it`);
      }
    }
  }
  if (problems.length) {
    throw new InvalidFleetFileError('recipes.yaml', problems);
  }
}

/** The effective value among `parts` and the scopes it came from, which `origins` also records. */
function selectScoped<T>(parts: Scoped<T>[], path: ValuePath, origins: Origin[]): Selected<T> {
  const found: Origin[] = [];
  const value = selectValue(parts, path, found);
  origins.push(...found);
  return { value, scopes: found[0]?.scopes ?? [] };
}

/**
 * Check every effective recipe on its own, then place the Node's uses as ordinary script steps,
 * named by use, nested use or addition, and step, such as `api.source.clone`, and as files and
 * keys. A file keeps its destination, and a key is named like a step. Each placed declaration has
 * a placement that says which uses and scopes placed it and why it waits.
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
    // Paths need the inputs, so only placed files and keys are checked for them.
    const placed = placeRecipe(definitions, name, selected, `recipes.${name}`, blank, [name], []);
    checkRemovals(placed);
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
  const all = [...placed.values()];
  checkRemovals({
    steps: all.flatMap((use) => use.steps),
    placements: new Map(all.flatMap((use) => [...use.placements])),
    files: all.flatMap((use) => use.files),
    keys: all.flatMap((use) => use.keys),
    packages: [],
    jobs: all.flatMap((use) => use.jobs),
  });
  return {
    steps: byName(all.flatMap((use) => use.steps)),
    placements: new Map(all.flatMap((use) => [...use.placements])),
    ...checkNatives(
      all.flatMap((use) => use.files),
      all.flatMap((use) => use.keys),
    ),
    packages: checkPackages(all.flatMap((use) => use.packages)),
    jobs: checkJobs(all.flatMap((use) => use.jobs)),
  };
}
