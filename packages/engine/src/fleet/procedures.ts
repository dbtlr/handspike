import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { EX_DATAERR, FatalError } from '@loomcli/core';
import { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { readDocument } from '../layers/read.js';
import { describeIssue, procedureStep, procedureStepInputs } from '../layers/scripts.js';
import type { ProcedureStep, ProcedureStepInputs } from '../layers/scripts.js';
import { isMap } from '../layers/values.js';
import { substituteWith } from '../layers/variables.js';
import type { Variables } from '../layers/variables.js';
import { canonicalPackageName } from '../packages/schema.js';
import { sourceInfo } from './disk.js';
import { InvalidFleetFileError } from './repo.js';
import type { Fleet } from './repo.js';
import { fleetName } from './schema.js';
import type { Host } from './schema.js';

// The procedures of a fleet: ordered stages, one file each under `fleet/procedures`, as
// docs/procedures.md describes them. A stage runs steps of its own or rolls out declarations of the
// Nodes' configuration. A procedure is no part of a Node's configuration, so nothing composes it
// into a scope.

export const procedureFolder = 'fleet/procedures';
const folder = 'fleet/procedures';

/** A procedure's name, which is its file's, and a stage's. */
export const procedureNameSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,47}$/u,
    'expected a lowercase letter first, then up to 47 more lowercase letters, digits or hyphens',
  );

/** The Nodes of a stage: one by its name, or every one that declares a tag. */
export type StageSelector = { readonly node: string } | { readonly tag: string };

const entryKinds = ['use', 'step', 'package', 'file', 'key', 'job'] as const;
/** One entry of a `rollout` list: a recipe use, or one declaration, as the plan names it. */
export type RolloutEntry = {
  readonly kind: (typeof entryKinds)[number];
  readonly name: string;
};

type StageHead = { readonly name: string; readonly on: StageSelector };
/** A stage that runs steps, which are work of one procedure run. */
export type StepStage = StageHead & { readonly steps: readonly ProcedureStep[] };
/** A stage that delivers changes to the declarations it lists. */
export type RolloutStage = StageHead & { readonly rollout: readonly RolloutEntry[] };
export type Stage = StepStage | RolloutStage;

export const isRollout = (stage: Stage): stage is RolloutStage => 'rollout' in stage;

/** What a failed step does: roll back what the procedure applied, or leave it in place. */
export const failureChoiceSchema = z.enum(['rollback', 'stop']);
export type FailureChoice = z.infer<typeof failureChoiceSchema>;

export type Procedure = {
  readonly name: string;
  /** The names of the values an operator supplies at each start. */
  readonly inputs: readonly string[];
  /** What the file says a failed step does. `failureChoice` gives the choice when it says nothing. */
  readonly onFailure?: FailureChoice;
  readonly stages: readonly Stage[];
};

/**
 * What a failed step of `procedure` does: what the operator chose for the run, then what the file
 * says, and otherwise a rollback when any step declares a down.
 */
export function failureChoice(
  { onFailure, stages }: Pick<Procedure, 'onFailure' | 'stages'>,
  chosen?: FailureChoice,
): FailureChoice {
  const declaresDown = stages.some(
    (stage) => !isRollout(stage) && stage.steps.some(({ down }) => down !== undefined),
  );
  return chosen ?? onFailure ?? (declaresDown ? 'rollback' : 'stop');
}

export class ProcedureNotFoundError extends FatalError {
  static override readonly code = 'procedure-not-found';
  static override readonly exitCode = EX_DATAERR;

  constructor(name: string, known: readonly string[]) {
    const choices =
      known.length === 0
        ? 'The fleet has no procedures yet.'
        : `Known procedures: ${known.join(', ')}.`;
    super(`No procedure named "${name}". ${choices} Declare it in ${folder}/${name}.yaml.`);
    this.name = 'ProcedureNotFoundError';
  }
}

const inputName = z
  .string()
  .refine(
    (name) => /^[A-Za-z0-9_-]+$/u.test(name) && name !== '__proto__',
    'an input name must use only ASCII letters, digits, - and _, and cannot be __proto__',
  );
const document = z.strictObject({
  inputs: z.array(inputName).default([]),
  onFailure: failureChoiceSchema.optional(),
  stages: z.array(z.unknown()).min(1),
});
const stageFields = z.strictObject({
  name: procedureNameSchema,
  on: z.union(
    [z.strictObject({ node: fleetName }), z.strictObject({ tag: fleetName })],
    'expected {node: <name>} or {tag: <name>}',
  ),
  rollout: z.array(z.unknown()).min(1).optional(),
  steps: z.array(z.unknown()).min(1).optional(),
});
const entryFields = z.union(
  entryKinds.map((kind) => z.strictObject({ [kind]: z.string().min(1) })),
  `expected one of ${entryKinds.join(', ')} with a name, such as {use: <name>}`,
);

// Reads `value` by `schema`, or throws with every issue after `where`.
function read<T extends z.ZodType>(schema: T, value: unknown, where = ''): z.output<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    // An input's own name says more than its position in the list.
    const issues = parsed.error.issues.map((issue) => {
      const [field, index] = issue.path;
      const named =
        field === 'inputs' &&
        typeof index === 'number' &&
        isMap(value) &&
        Array.isArray(value.inputs)
          ? `inputs: ${String(value.inputs[index])}: ${issue.message}`
          : describeIssue(issue);
      return `${where}${named}`;
    });
    throw new Error(issues.join('; '));
  }
  return parsed.data;
}

function refuseRepeats(names: readonly string[], describe: (name: string) => string) {
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) {
    throw new Error(`${describe(repeated)} is declared twice`);
  }
}

const named = (value: unknown, position: number): string =>
  isMap(value) && typeof value.name === 'string' ? value.name : `#${String(position + 1)}`;

// A step takes outputs only from the steps above it in its stage, which ran before it on its Node.
function checkReferences(steps: readonly ProcedureStep[], where: (step: string) => string) {
  const above = new Map<string, ProcedureStep>();
  for (const step of steps) {
    for (const input of Object.values(step.inputs)) {
      if (typeof input === 'string') {
        continue;
      }
      const producer = above.get(input.step);
      if (producer === undefined) {
        throw new Error(
          `${where(step.name)}takes output ${input.output} from step ${input.step}, but ${input.step} is not above it in this stage`,
        );
      }
      if (!producer.outputs.includes(input.output)) {
        throw new Error(
          `${where(step.name)}undeclared output ${input.output} from step ${input.step}`,
        );
      }
    }
    above.set(step.name, step);
  }
}

// A rollback reads a step's output again through its check, and an action has none. So a step with a
// down takes no output that comes from an action, whether directly or through the steps above it.
// The references have been checked, so every producer is above the step that takes its output.
function checkDowns(steps: readonly ProcedureStep[], where: (step: string) => string) {
  // The action that each step's outputs lead back to, for the steps that have one.
  const actions = new Map<string, string>();
  for (const step of steps) {
    for (const input of Object.values(step.inputs)) {
      const action = typeof input === 'string' ? undefined : actions.get(input.step);
      if (typeof input === 'string' || action === undefined) {
        continue;
      }
      if (step.down !== undefined) {
        const source =
          input.step === action
            ? `action ${action}`
            : `step ${input.step}, whose own inputs lead back to action ${action}`;
        throw new Error(
          `${where(step.name)}a step with a down cannot take output ${input.output} from ${source}, because a rollback cannot read an action's output again. Have ${action} write the value to a file that the down reads`,
        );
      }
      actions.set(step.name, action);
    }
    if (step.check === undefined) {
      actions.set(step.name, step.name);
    }
  }
}

// The name as the plan has it on the Node, so that one spelled another way cannot miss it.
function entryName(kind: RolloutEntry['kind'], name: string): string {
  if (name.includes('${')) {
    throw new Error(
      `a rollout cannot use the procedure's inputs, because a Node that was away catches up from the folder, where they do not exist. Write the name itself`,
    );
  }
  switch (kind) {
    case 'use': {
      if (!name.split('.').every((part) => /^[A-Za-z0-9_-]+$/u.test(part))) {
        throw new Error('expected the name of a use, with a dot before each use inside it');
      }
      return name;
    }
    case 'package': {
      const brew = /^brew:(formula|cask|tap):(.+)$/u.exec(name);
      if (brew !== null) {
        return `brew:${brew[1]!}:${canonicalPackageName(brew[1] as 'formula' | 'cask' | 'tap', brew[2]!)}`;
      }
      if (!/^(?:apt|mise):./u.test(name)) {
        throw new Error('expected apt:<name>, mise:<name> or brew:<kind>:<name>');
      }
      return name;
    }
    case 'file': {
      const path = declaredPath(name);
      if (!path.startsWith('~/')) {
        throw new Error('expected a destination under ~/');
      }
      return path;
    }
    default: {
      return name;
    }
  }
}

function readEntry(value: unknown, position: number, stageAt: string): RolloutEntry {
  const at = `${stageAt}, rollout entry`;
  const [kind, name] = Object.entries(
    read(entryFields, value, `${at} #${String(position + 1)}: `),
  )[0] as [RolloutEntry['kind'], string];
  try {
    return { kind, name: entryName(kind, name) };
  } catch (error) {
    throw new Error(
      `${at} ${kind} ${name}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

function readStage(value: unknown, position: number): Stage {
  const stageAt = `stage ${named(value, position)}`;
  const { name, on, rollout, steps: raw } = read(stageFields, value, `${stageAt}: `);
  if (rollout !== undefined && raw === undefined) {
    return { name, on, rollout: rollout.map((entry, index) => readEntry(entry, index, stageAt)) };
  }
  if (raw === undefined || rollout !== undefined) {
    throw new Error(`${stageAt}: a stage has either steps or rollout, and never both`);
  }
  const where = (step: string) => `${stageAt}, step ${step}: `;
  const steps = raw.map((step, index) => procedureStep(where(named(step, index)), step));
  refuseRepeats(
    steps.map((step) => step.name),
    (step) => `${stageAt}: step ${step}`,
  );
  checkReferences(steps, where);
  checkDowns(steps, where);
  return { name, on, steps };
}

function readProcedure(name: string, raw: unknown): Procedure {
  read(procedureNameSchema, name, `the file name "${name}": `);
  const { inputs, onFailure, stages: declared } = read(document, raw ?? {});
  refuseRepeats(inputs, (input) => `input ${input}`);
  const stages = declared.map(readStage);
  refuseRepeats(
    stages.map((stage) => stage.name),
    (stage) => `stage ${stage}`,
  );
  return { inputs, name, stages, ...(onFailure !== undefined && { onFailure }) };
}

/** The names of the fleet's procedure files, sorted, valid or not. */
export async function procedureNames(repo: string): Promise<string[]> {
  if (!sourceInfo(repo, join(repo, folder))?.isDirectory()) {
    return [];
  }
  return (await readdir(join(repo, folder)))
    .filter((file) => file.endsWith('.yaml'))
    .map((file) => file.slice(0, -'.yaml'.length))
    .toSorted();
}

/**
 * Reads and checks the whole file of the procedure `name`. Throws `ProcedureNotFoundError` for a
 * name no file has, and `InvalidFleetFileError` for a file that breaks a rule of the format.
 */
export async function loadProcedure(repo: string, name: string): Promise<Procedure> {
  const known = await procedureNames(repo);
  if (!known.includes(name)) {
    throw new ProcedureNotFoundError(name, known);
  }
  return readDocument(repo, join(repo, folder, `${name}.yaml`), (raw) => readProcedure(name, raw));
}

/** Whether `on` selects `host`. */
export const selects = ({ on }: Pick<Stage, 'on'>, host: Host): boolean =>
  'node' in on ? host.name === on.node : host.tags.includes(on.tag);

/** The Nodes `stage` selects, by name. Refuses a stage that selects none. */
export function stageNodes(
  fleet: Fleet,
  procedure: string,
  stage: Pick<Stage, 'name' | 'on'>,
): Host[] {
  const { name, on } = stage;
  const selected = fleet.hosts
    .filter((host) => selects(stage, host))
    .toSorted((a, b) => (a.name < b.name ? -1 : 1));
  if (selected.length === 0) {
    throw new InvalidFleetFileError(`${folder}/${procedure}.yaml`, [
      'node' in on
        ? `stage ${name}: selects no Node, because fleet/hosts declares no ${on.node}`
        : `stage ${name}: selects no Node, because none declares the tag ${on.tag}`,
    ]);
  }
  return selected;
}

/**
 * The steps of `stage` as `host` receives them: each environment input filled in from the
 * procedure's `inputs`, then from the `variables` the Node composes. It takes nothing else of the
 * Node's configuration, so a valid edit elsewhere in it never changes a procedure. The caller
 * composes every variable of the Node, so one that does not compose refuses the procedure even
 * when no step names it.
 */
export function stageSteps(
  variables: Variables,
  host: Host,
  procedure: string,
  stage: StepStage,
  inputs: ReadonlyMap<string, string>,
): ProcedureStepInputs[] {
  return stage.steps.map((step) => {
    const at = `${folder}/${procedure}.yaml: stage ${stage.name}, step ${step.name}`;
    const filled = Object.entries(step.inputs).map(([key, input]) => [
      key,
      typeof input === 'string'
        ? String(
            substituteWith(
              input,
              (name) => inputs.get(name) ?? variables.get(name),
              `${at}.inputs.${key}`,
              (name, token) =>
                `${name} is neither an input of the procedure nor a variable of ${host.name}. Declare it, or escape the reference as $${token}`,
            ),
          )
        : input,
    ]);
    const parsed = procedureStepInputs.safeParse({
      ...step,
      inputs: Object.fromEntries(filled),
      procedure,
      stage: stage.name,
    });
    if (!parsed.success) {
      throw new InvalidFleetFileError(at, parsed.error.issues.map(describeIssue));
    }
    return parsed.data;
  });
}

/**
 * What the procedures that select `host` need of its sudo rules: whether any of their steps is
 * elevated, and the commands they list. A procedure that does not read is left out, since every plan
 * then refuses and says so.
 */
export async function procedureSudo(repo: string, host: Host) {
  const loaded = await Promise.allSettled(
    (await procedureNames(repo)).map(async (name) => loadProcedure(repo, name)),
  );
  const steps = loaded
    .flatMap((each) => (each.status === 'fulfilled' ? each.value.stages : []))
    .filter((stage) => selects(stage, host))
    .flatMap((stage) => (isRollout(stage) ? [] : stage.steps));
  return {
    commands: steps.flatMap((step) => step.passwordlessSudo ?? []),
    elevated: steps.some(({ elevation }) => elevation === 'sudo' || elevation === 'root'),
  };
}
