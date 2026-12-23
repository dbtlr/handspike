import { sha256 } from '../capture/files.js';
import type { Operation } from '../formula/formula.js';
import { filesFile, filesLink, filesRetire } from '../formulas/files.js';
import { jobFormula } from '../formulas/jobs.js';
import { packageFormula } from '../formulas/packages.js';
import { scriptMoveNames, scriptStep, scriptThing } from '../formulas/scripts.js';
import { settingsKey } from '../formulas/settings.js';
import type { Job } from '../jobs/schema.js';
import type { Composed } from '../layers/compose.js';
import type { FileEntry } from '../layers/files.js';
import type { DeclaredPackage } from '../layers/packages.js';
import type { Placement } from '../layers/recipes.js';
import type { Script } from '../layers/scripts.js';
import { isMap } from '../layers/values.js';
import { networkPackage, packageKey } from '../packages/schema.js';
import { subject as keySubject } from '../settings/schema.js';
import type { DeclaredKey } from '../settings/schema.js';
import { placedRequirements, renderFiles } from './files.js';
import type { Change } from './types.js';

// The declarations of one Node by the thing each manages, so that an operation of a plan can be
// told to belong to a declaration, or to one the Node no longer has.

/** A file as the Node composes it: its content by digest, or its link target, or its removal. */
export type FileValue =
  | { readonly link: string }
  | { readonly state: 'absent' }
  | {
      /** Null for bytes that are not UTF-8 text, which no operation can carry. */
      readonly sha256: string | null;
      readonly executable: boolean;
      readonly mode?: number;
    };

type Valued =
  | { readonly kind: 'step'; readonly value: Script }
  | { readonly kind: 'package'; readonly value: DeclaredPackage }
  | { readonly kind: 'file'; readonly value: FileValue }
  | { readonly kind: 'key'; readonly value: DeclaredKey }
  | { readonly kind: 'job'; readonly value: Job };

/** One declaration, with its whole text as the Node composes it. */
export type Declaration = Valued & {
  /** The id of the operation that manages it, which a file and a link at one path share. */
  readonly thing: string;
  /** Its name on the Node, as the plan and a `rollout` entry give it. */
  readonly name: string;
  /** Each use that places it, and each that encloses one, by its dotted name, such as `api.source`. */
  readonly uses: readonly string[];
  /** The ids of the operations a file, key or job waits for. A step's own value says what it waits for. */
  readonly requires?: readonly string[];
};

const fileThing = (path: string) => `${filesFile.name}:${path}`;

// A use's own name is the last part of the place that declares it: `use.api.compose.env` is `env`.
function usesOf(placements: readonly (Pick<Placement, 'uses'> | undefined)[]): string[] {
  const found = placements.flatMap((placement) => {
    const names = (placement?.uses ?? []).map(({ at }) => at.slice(at.lastIndexOf('.') + 1));
    return names.map((_, index) => names.slice(0, index + 1).join('.'));
  });
  return [...new Set(found)];
}

function fileValue(
  entry: FileEntry | undefined,
  content: { readonly content: string | null; readonly executable: boolean } | undefined,
): FileValue | undefined {
  if (entry !== undefined && ('link' in entry || 'state' in entry)) {
    return entry;
  }
  return (
    content && {
      executable: content.executable,
      sha256: content.content === null ? null : sha256(content.content),
      ...(entry?.mode === undefined ? {} : { mode: entry.mode }),
    }
  );
}

/** Every declaration of the Node `composed` is for, by its thing. */
export async function declarations(composed: Composed): Promise<Map<string, Declaration>> {
  const { entries, jobs, keys, nativePlacements, packages, placements, scripts } = composed;
  const found = new Map<string, Declaration>();
  const add = (declaration: Declaration) => found.set(declaration.thing, declaration);
  const placedBy = (placement: Placement | undefined) => {
    const { requires } = placedRequirements(placement, composed);
    return {
      uses: usesOf([placement]),
      ...(requires.length > 0 && { requires: requires.toSorted() }),
    };
  };
  for (const [name, value] of scripts) {
    add({
      kind: 'step',
      name,
      thing: scriptThing(name),
      uses: usesOf([placements.get(name)]),
      value,
    });
  }
  for (const value of packages?.items ?? []) {
    const name = packageKey(value);
    const uses = usesOf(packages?.sources.get(name)?.placements ?? []);
    add({ kind: 'package', name, thing: `${packageFormula.name}:${name}`, uses, value });
  }
  const contents = new Map((await renderFiles(composed)).map((file) => [file.path, file]));
  for (const name of new Set([...entries.keys(), ...contents.keys()])) {
    const value = fileValue(entries.get(name), contents.get(name));
    if (value !== undefined) {
      const placed = placedBy(nativePlacements?.files.get(name));
      add({ kind: 'file', name, thing: fileThing(name), value, ...placed });
    }
  }
  for (const [name, value] of keys ?? []) {
    const placed = placedBy(nativePlacements?.keys.get(name));
    add({ kind: 'key', name, thing: `${settingsKey.name}:${keySubject(value)}`, value, ...placed });
  }
  for (const [name, value] of jobs ?? []) {
    const placed = placedBy(nativePlacements?.jobs.get(name));
    add({ kind: 'job', name, thing: `${jobFormula.name}:${name}`, value, ...placed });
  }
  return found;
}

/** Whether carrying out `declaration` can change the Node's network, so its checks must follow. */
export function declaresNetworkChange({ kind, value }: Declaration): boolean {
  switch (kind) {
    case 'step': {
      return value.changesNetwork === true;
    }
    case 'package': {
      return value.changesNetwork === true || networkPackage(value);
    }
    default: {
      return false;
    }
  }
}

/** A thing an operation acts on. `withdraws` marks one it takes away because nothing declares it. */
export type Touched = { readonly thing: string; readonly withdraws: boolean };

const has = (inputs: unknown, field: string, value: unknown) =>
  isMap(inputs) && inputs[field] === value;

/**
 * The things `op` acts on. A move of a step's kept check gives up the old name and takes up the new
 * one. A read of a step's outputs acts on nothing, and neither does work of no declaration's own.
 */
export function touchedBy({
  formula,
  id,
  inputs,
}: Pick<Operation, 'formula' | 'id' | 'inputs'>): Touched[] {
  const move = scriptMoveNames(id);
  if (move !== undefined) {
    return [
      { thing: scriptThing(move.to), withdraws: false },
      { thing: scriptThing(move.from), withdraws: true },
    ];
  }
  switch (formula) {
    case filesLink.name: {
      return [{ thing: fileThing(id.slice(filesLink.name.length + 1)), withdraws: false }];
    }
    case filesRetire.name: {
      return [{ thing: fileThing(id.slice(filesRetire.name.length + 1)), withdraws: true }];
    }
    case filesFile.name: {
      return [{ thing: id, withdraws: false }];
    }
    case scriptStep.name:
    case packageFormula.name: {
      return [{ thing: id, withdraws: has(inputs, 'retire', true) }];
    }
    case settingsKey.name: {
      return [{ thing: id, withdraws: has(inputs, 'withdraw', true) }];
    }
    case jobFormula.name: {
      return [{ thing: id, withdraws: has(inputs, 'job', null) }];
    }
    default: {
      return [];
    }
  }
}

/**
 * The things a change leaves to do: those its operation acts on, or the one it reports that no
 * operation can bring to its declaration. A setting left at the Node's own value is no such thing.
 */
export function thingsOf({ action, item, op, provider }: Change): string[] {
  if (op !== undefined) {
    return touchedBy(op).map(({ thing }) => thing);
  }
  if (provider === 'files') {
    return action === 'missing' ? [fileThing(item)] : [];
  }
  // A thing whose formula version the Agent lost is named by its id.
  return item.startsWith(`${provider}:`) ? [item] : [];
}

/** The things the operation with this id acts on, for one whose inputs are no longer known. */
export const thingsOfId = (id: string): string[] =>
  touchedBy({ formula: id.slice(0, id.indexOf(':')), id, inputs: undefined }).map(
    ({ thing }) => thing,
  );
