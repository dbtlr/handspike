import { z } from 'zod';

import { InvalidFleetFileError } from '../fleet/repo.js';
import { passwordlessSudoSchema } from '../inventory/permissions.js';
import { needsFactsSchema } from '../inventory/schema.js';
import { isMap, selectValue } from './values.js';
import type { Origin, Scoped } from './values.js';
import { substituteText } from './variables.js';
import type { Variables } from './variables.js';

const text = z.string().refine((s) => s.isWellFormed() && !s.includes('\0'), 'invalid text');
const body = text.refine((s) => s.trim() !== '', 'expected a Bash body');
const identifier = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, 'expected a shell identifier');
// Bash assigns special variables even in a non-login shell. A check and its apply
// could otherwise agree on a value the declaration never supplied.
const reserved = new Set([
  '_',
  'BASH',
  'BASH_ARGC',
  'BASH_ARGV',
  'BASH_COMMAND',
  'BASH_ENV',
  'BASH_LINENO',
  'BASH_SOURCE',
  'BASH_SUBSHELL',
  'BASH_VERSION',
  'BASH_VERSINFO',
  'BASHOPTS',
  'BASHPID',
  'ENV',
  'EPOCHREALTIME',
  'EPOCHSECONDS',
  'FUNCNAME',
  'HOME',
  'IFS',
  'LINENO',
  'OLDPWD',
  'OPTERR',
  'OPTIND',
  'PATH',
  'PIPESTATUS',
  'PPID',
  'PWD',
  'RANDOM',
  'SECONDS',
  'SHELLOPTS',
  'SHLVL',
  'SRANDOM',
  'HANDSPIKE_ENV',
  'HANDSPIKE_OUTPUTS',
  'HANDSPIKE_STATE',
  'SUDO_ASKPASS',
  '__proto__',
]);
const environmentName = identifier.refine((key) => !reserved.has(key), 'reserved environment name');
const reference = z.strictObject({ step: body, output: identifier });
const seconds = z.number().int().positive();
export const scriptDefaults = {
  state: 'present',
  checkTimeoutSeconds: 30,
  changeTimeoutSeconds: 600,
  inputs: {},
  outputs: [],
} as const;
const fields = z.strictObject({
  state: z.enum(['present', 'absent']),
  elevation: z.enum(['user', 'sudo', 'root']).optional(),
  checkAs: z.literal('user').optional(),
  changesNetwork: z.boolean().optional(),
  passwordlessSudo: passwordlessSudoSchema.optional(),
  check: body,
  apply: body.optional(),
  down: body.optional(),
  checkTimeoutSeconds: seconds,
  changeTimeoutSeconds: seconds,
  inputs: z.record(environmentName, z.union([text, reference])),
  outputs: z.array(identifier),
});

// Inventory requirements belong to the recipe. Version 1 Agents know only the script fields.
function validOverride(step: { checkAs?: string | undefined; elevation?: string | undefined }) {
  return !step.checkAs || step.elevation === 'root';
}
const declaration = fields
  .extend({ needsFacts: needsFactsSchema.optional() })
  .refine(validOverride, 'checkAs requires root elevation');
// A step in a repeat can also take one of its entry's values.
const repeatedStep = fields
  .extend({
    needsFacts: needsFactsSchema.optional(),
    inputs: z.record(
      environmentName,
      z.union([text, reference, z.strictObject({ entry: z.string() })]),
    ),
  })
  .refine(validOverride, 'checkAs requires root elevation');
// A step in a named recipe can also take a reference that a use of that recipe exposes.
const recipeStepDeclaration = fields
  .extend({
    needsFacts: needsFactsSchema.optional(),
    inputs: z.record(
      environmentName,
      z.union([text, reference, z.strictObject({ ref: z.string() })]),
    ),
  })
  .refine(validOverride, 'checkAs requires root elevation');

export const recordedScript = fields
  .pick({ check: true, checkTimeoutSeconds: true, inputs: true, outputs: true })
  .extend({
    account: z.enum(['user', 'root']).optional(),
    name: body,
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
  });
export type RecordedScript = z.output<typeof recordedScript>;

export const scriptInputs = fields.extend({ name: body }).superRefine((step, ctx) => {
  if (!validOverride(step)) {
    ctx.addIssue({ code: 'custom', message: 'checkAs requires root elevation' });
  }
  const change = step.state === 'absent' ? 'down' : 'apply';
  if (!step[change]) {
    ctx.addIssue({ code: 'custom', message: `state ${step.state} requires ${change}` });
  }
  if (new Set(step.outputs).size !== step.outputs.length) {
    ctx.addIssue({ code: 'custom', message: 'duplicate output name' });
  }
  for (const key of step.outputs) {
    if (Object.hasOwn(step.inputs, key) || (step.down && reserved.has(key))) {
      ctx.addIssue({ code: 'custom', message: `output ${key} collides with an environment input` });
    }
  }
});
// The Hub plans with `prerequisites`, the steps a reference made this one wait for, and
// `packagePrerequisites`, the packages it made it wait for, each by its key on the Node, such as
// `mise:node`. Like `needsFacts`, they never reach the Agent as a step field.
const recipeStep = scriptInputs.safeExtend({
  needsFacts: declaration.shape.needsFacts,
  prerequisites: z.array(body).optional(),
  packagePrerequisites: z.array(z.string()).optional(),
  // The files, links and keys a reference made it wait for: a file or link by its destination, a key
  // by its name as the Hub places it.
  nativePrerequisites: z
    .array(z.strictObject({ step: z.string(), kind: z.enum(['file', 'link', 'key']) }))
    .optional(),
});
export type Script = z.output<typeof recipeStep>;
// Withdrawal only forgets a check. It carries no executable body.
export const scriptOperation = z.union([
  scriptInputs,
  z.strictObject({ name: body, retire: z.literal(true) }),
]);
export type ScriptOperation = z.output<typeof scriptOperation>;
// A move names the check the Agent keeps now by its step's old name and digest, and carries the
// step as declared under its new name, whose recorded form replaces it.
export const scriptMoveOperation = z.strictObject({
  from: z.strictObject({ name: body, digest: recordedScript.shape.digest }),
  step: scriptInputs,
});
export type ScriptMoveOperation = z.output<typeof scriptMoveOperation>;
type Declaration = z.output<typeof declaration>;
export type RepeatedDeclaration = z.output<typeof repeatedStep>;
export type RecipeStepDeclaration = z.output<typeof recipeStepDeclaration>;
export type ScriptParts = Map<string, Scoped<Declaration>[]>;

const describeIssue = (issue: z.core.$ZodIssue) =>
  issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message;

function parseDeclaration<T extends z.ZodType>(
  schema: T,
  name: string,
  value: unknown,
): z.output<T> {
  if (isMap(value) && isMap(value.inputs) && Object.hasOwn(value.inputs, '__proto__')) {
    throw new Error(`${name}: __proto__ cannot be passed as an environment input`);
  }
  const parsed = schema.safeParse(isMap(value) ? { ...scriptDefaults, ...value } : value);
  if (!parsed.success) {
    throw new Error(`${name}: ${parsed.error.issues.map(describeIssue).join(', ')}`);
  }
  return parsed.data;
}

export function scriptDeclarations(raw: unknown) {
  if (!isMap(raw)) {
    throw new Error('expected a map of names to script steps');
  }
  return Object.entries(raw).map(([name, value]) => ({
    name,
    value: parseDeclaration(declaration, name, value),
  }));
}

export function repeatedDeclaration(name: string, value: unknown): RepeatedDeclaration {
  return parseDeclaration(repeatedStep, name, value);
}

export function recipeStepDeclarationOf(name: string, value: unknown): RecipeStepDeclaration {
  return parseDeclaration(recipeStepDeclaration, name, value);
}

/** Check a composed step whose environment inputs are final. `source` names it in an error. */
export function scriptStep(source: string, step: unknown): Script {
  const parsed = recipeStep.safeParse(step);
  if (!parsed.success) {
    throw new InvalidFleetFileError(source, parsed.error.issues.map(describeIssue));
  }
  return parsed.data;
}

/** Steps that `repeats.yaml` and `recipes.yaml` place, by name. */
export type PlacedSteps = {
  repeats?: ReadonlyMap<string, Script>;
  recipes?: ReadonlyMap<string, Script>;
};

/** Placed steps join the fleet's own steps before ordering. */
export function composeScripts(
  parts: ScriptParts,
  variables: Variables,
  origins: Origin[],
  { repeats = new Map(), recipes = new Map() }: PlacedSteps = {},
) {
  const scripts = new Map<string, Script>();
  const sources = new Map<string, string>();
  for (const [name, choices] of parts) {
    const step = selectValue(choices, ['scripts', name], origins);
    const inputs = Object.fromEntries(
      Object.entries(step.inputs).map(([key, value]) => [
        key,
        typeof value === 'string'
          ? substituteText(value, variables, `scripts.yaml: ${name}.inputs.${key}`)
          : value,
      ]),
    );
    scripts.set(name, scriptStep(`scripts.yaml: ${name}`, { ...step, name, inputs }));
    sources.set(name, 'scripts.yaml');
  }
  for (const [file, placed] of [
    ['repeats.yaml', repeats],
    ['recipes.yaml', recipes],
  ] as const) {
    for (const [name, step] of placed) {
      const other = sources.get(name);
      if (other !== undefined) {
        throw new InvalidFleetFileError(`${file}: ${name}`, [
          other === 'scripts.yaml'
            ? `${name} is also a step in scripts.yaml. Rename one of them`
            : `${name} is also placed by ${other}. Rename one of them`,
        ]);
      }
      scripts.set(name, step);
      sources.set(name, file);
    }
  }
  return orderScripts(scripts, sources);
}

export function dependencies(step: Pick<Script, 'inputs'>) {
  return Object.values(step.inputs).filter((input) => typeof input !== 'string');
}

/**
 * The steps in an order that keeps every producer, and every prerequisite, ahead of the steps
 * that need it, even across scopes. `sources` names the file each step came from, which is
 * `scripts.yaml` when it names none.
 */
export function orderScripts(
  scripts: ReadonlyMap<string, Script>,
  sources: ReadonlyMap<string, string> = new Map(),
) {
  const ordered = new Map<string, Script>();
  const visiting = new Set<string>();
  function visit(step: Script) {
    if (ordered.has(step.name)) {
      return;
    }
    const invalid = (reason: string) =>
      new InvalidFleetFileError(`${sources.get(step.name) ?? 'scripts.yaml'}: ${step.name}`, [
        reason,
      ]);
    if (visiting.has(step.name)) {
      throw invalid(`dependency cycle through ${[...visiting, step.name].join(' → ')}`);
    }
    visiting.add(step.name);
    for (const input of dependencies(step)) {
      const producer = scripts.get(input.step);
      if (!producer) {
        throw invalid(`unknown step ${input.step}`);
      }
      // An absent consumer is removed before its absent producer, which still holds the output.
      if (producer.state === 'absent' && step.state !== 'absent') {
        throw invalid(
          `takes output ${input.output} from step ${input.step}, which is absent. A present step cannot take an output from an absent step`,
        );
      }
      if (!producer.outputs.includes(input.output)) {
        throw invalid(`undeclared output ${input.output} from step ${input.step}`);
      }
      visit(producer);
    }
    for (const name of step.prerequisites ?? []) {
      const producer = scripts.get(name);
      if (!producer) {
        throw invalid(`requires unknown step ${name}`);
      }
      // Removal through a reference is not planned yet, so a reference cannot rest on an absent step.
      if (producer.state === 'absent') {
        throw invalid(
          `requires step ${name}, which is absent. A reference cannot name what an absent step managed`,
        );
      }
      visit(producer);
    }
    visiting.delete(step.name);
    ordered.set(step.name, step);
  }
  for (const step of scripts.values()) {
    visit(step);
  }
  return ordered;
}
