import { InvalidFleetFileError } from '../fleet/repo.js';
import { repeatedDeclaration, scriptStep } from './scripts.js';
import type { RepeatedDeclaration, Script } from './scripts.js';
import { isMap, selectValue } from './values.js';
import type { Origin, Scoped } from './values.js';
import { substituteText } from './variables.js';
import type { Variables } from './variables.js';

/** A repeat's inputs and steps, which compose as one unit. */
type Definition = { inputs: string[]; steps: Record<string, RepeatedDeclaration> };
/** An entry's values and declared state, or null when a scope withdraws the entry. */
type Entry = { state: 'present' | 'absent'; values: Record<string, string> } | null;
export type RepeatParts = Map<
  string,
  { definitions: Scoped<Definition>[]; entries: Map<string, Scoped<Entry>[]> }
>;

// Names join into `<repeat>.<entry>.<step>`, so a dot in any of them would make that name ambiguous.
function checkName(name: string, kind: string) {
  if (!/^[A-Za-z0-9_-]+$/u.test(name)) {
    throw new Error(`${kind} name "${name}" must use only ASCII letters, digits, - and _`);
  }
  if (name === '__proto__') {
    throw new Error(`${kind} name __proto__ is reserved`);
  }
}

function definition(repeat: string, inputs: unknown, steps: unknown): Definition {
  if (!Array.isArray(inputs) || !inputs.every((input) => typeof input === 'string')) {
    throw new Error(`${repeat}.inputs: expected a list of input names`);
  }
  for (const input of inputs) {
    checkName(input, `${repeat}: input`);
    if (input === 'state') {
      throw new Error(`${repeat}: an input cannot be named state`);
    }
  }
  const duplicate = inputs.find((input, index) => inputs.indexOf(input) !== index);
  if (duplicate !== undefined) {
    throw new Error(`${repeat}: duplicate input ${duplicate}`);
  }
  if (!isMap(steps)) {
    throw new Error(`${repeat}.steps: expected a map of names to script steps`);
  }
  return {
    inputs,
    steps: Object.fromEntries(
      Object.entries(steps).map(([step, value]) => {
        checkName(step, `${repeat}: step`);
        return [step, repeatedDeclaration(`${repeat}.steps.${step}`, value)];
      }),
    ),
  };
}

function entries(repeat: string, raw: unknown): [string, Entry][] {
  if (!isMap(raw)) {
    throw new Error(`${repeat}.entries: expected a map of entry names to their values`);
  }
  return Object.entries(raw).map(([entry, values]) => {
    checkName(entry, `${repeat}: entry`);
    if (values === null) {
      return [entry, null];
    }
    const where = `${repeat}.entries.${entry}`;
    if (!isMap(values)) {
      throw new Error(`${where}: expected a map of input names to text, or null to withdraw it`);
    }
    // `state` sits beside the inputs, which is why no repeat may declare an input of that name.
    const { state = 'present', ...inputs } = values;
    if (state !== 'present' && state !== 'absent') {
      throw new Error(`${where}.state: expected present or absent`);
    }
    for (const [input, value] of Object.entries(inputs)) {
      if (typeof value !== 'string') {
        throw new Error(`${where}.${input}: expected text`);
      }
    }
    return [entry, { state, values: inputs as Record<string, string> }];
  });
}

/** Read one scope's `repeats.yaml` into the parts that compose across scopes. */
export function addRepeats(parts: RepeatParts, scope: string, raw: unknown) {
  if (!isMap(raw)) {
    throw new Error('expected a map of repeat names to repeats');
  }
  for (const [repeat, value] of Object.entries(raw)) {
    checkName(repeat, 'repeat');
    if (!isMap(value)) {
      throw new Error(`${repeat}: expected a map with inputs and steps, entries, or both`);
    }
    const unknown = Object.keys(value).find((key) => !['inputs', 'steps', 'entries'].includes(key));
    if (unknown !== undefined) {
      throw new Error(
        `${repeat}: unknown field ${unknown}. A repeat holds inputs, steps and entries`,
      );
    }
    const part: NonNullable<ReturnType<RepeatParts['get']>> = parts.get(repeat) ?? {
      definitions: [],
      entries: new Map(),
    };
    if (value.steps !== undefined || value.inputs !== undefined) {
      if (value.steps === undefined) {
        throw new Error(`${repeat}: declare its steps with its inputs`);
      }
      part.definitions.push({ scope, value: definition(repeat, value.inputs ?? [], value.steps) });
    }
    if (value.entries !== undefined) {
      for (const [entry, values] of entries(repeat, value.entries)) {
        const choices = part.entries.get(entry) ?? [];
        choices.push({ scope, value: values });
        part.entries.set(entry, choices);
      }
    }
    parts.set(repeat, part);
  }
}

/**
 * Build one entry's steps. Without variables, only checks the steps a definition declares. Every
 * step of an absent entry is an absent step, whatever state the step itself declares.
 */
function placeEntry(
  repeat: string,
  { inputs, steps }: Definition,
  entry: string,
  { state, values }: NonNullable<Entry>,
  variables?: Variables,
) {
  const placed: Script[] = [];
  for (const [step, declaration] of Object.entries(steps)) {
    const source = `repeats.yaml: ${repeat}.steps.${step}`;
    const environment = Object.fromEntries(
      Object.entries(declaration.inputs).map(([key, input]) => {
        if (typeof input === 'string') {
          return [
            key,
            variables ? substituteText(input, variables, `${source}.inputs.${key}`) : input,
          ];
        }
        if ('entry' in input) {
          if (!inputs.includes(input.entry)) {
            throw new InvalidFleetFileError(source, [
              `${key} takes undeclared input ${input.entry}. Declare it in ${repeat}.inputs`,
            ]);
          }
          return [key, values[input.entry]];
        }
        if (!Object.hasOwn(steps, input.step)) {
          throw new InvalidFleetFileError(source, [
            `${input.step} is not a step of repeat ${repeat}`,
          ]);
        }
        return [key, { step: `${repeat}.${entry}.${input.step}`, output: input.output }];
      }),
    );
    const name = `${repeat}.${entry}.${step}`;
    if (state === 'absent' && declaration.down === undefined) {
      throw new InvalidFleetFileError(`repeats.yaml: ${repeat}.entries.${entry}`, [
        `the entry is absent, and its step ${step} has no down. Give the step a down, or withdraw the entry with null to leave its resources in place`,
      ]);
    }
    placed.push(
      scriptStep(source, {
        ...declaration,
        name,
        inputs: environment,
        ...(state === 'absent' ? { state } : {}),
      }),
    );
  }
  return placed;
}

/** Place each entry's steps, in entry name order, as ordinary script steps. */
export function composeRepeats(parts: RepeatParts, variables: Variables, origins: Origin[]) {
  const scripts = new Map<string, Script>();
  for (const [repeat, part] of [...parts].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    const declared = part.definitions.length
      ? selectValue(part.definitions, ['repeats', repeat], origins)
      : undefined;
    if (declared) {
      const blank = Object.fromEntries(declared.inputs.map((input) => [input, '']));
      placeEntry(repeat, declared, '_', { state: 'present', values: blank });
    }
    for (const entry of [...part.entries.keys()].toSorted()) {
      const source = `repeats.yaml: ${repeat}.entries.${entry}`;
      const values = selectValue(
        part.entries.get(entry)!,
        ['repeats', repeat, 'entries', entry],
        origins,
      );
      // A withdrawal is refused too, so a misspelled repeat name cannot leave the entry placed.
      if (!declared) {
        throw new InvalidFleetFileError(`repeats.yaml: ${repeat}`, [
          `entry ${entry} is declared, but no scope declares its steps`,
        ]);
      }
      if (values === null) {
        continue;
      }
      // An absent entry keeps its values, because each step's down works on them.
      const { state, values: inputs } = values;
      const unknown = Object.keys(inputs).find((input) => !declared.inputs.includes(input));
      if (unknown !== undefined) {
        throw new InvalidFleetFileError(source, [`unknown input ${unknown}`]);
      }
      const missing = declared.inputs.find((input) => !Object.hasOwn(inputs, input));
      if (missing !== undefined) {
        throw new InvalidFleetFileError(source, [`missing input ${missing}`]);
      }
      const substituted = Object.fromEntries(
        Object.entries(inputs).map(([input, text]) => [
          input,
          substituteText(text, variables, `${source}.${input}`),
        ]),
      );
      const placed = placeEntry(repeat, declared, entry, { state, values: substituted }, variables);
      for (const step of placed) {
        scripts.set(step.name, step);
      }
    }
  }
  return scripts;
}
