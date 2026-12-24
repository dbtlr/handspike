import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { EX_DATAERR, FatalError } from '@loomcli/core';

import { compose } from '../layers/compose.js';
import type { Composed } from '../layers/compose.js';
import { declarations } from '../plan/declarations.js';
import type { Declaration } from '../plan/declarations.js';
import {
  isRollout,
  loadProcedure,
  procedureFolder,
  procedureNames,
  stageNodes,
} from './procedures.js';
import type { RolloutEntry } from './procedures.js';
import { InvalidFleetFileError, loadFleet } from './repo.js';

// Which declarations the fleet's procedures list for a stage, on each of its Nodes. Every plan reads
// them all, because a list it skipped would stop holding what it names. So whatever keeps one from
// being read, or makes it list nothing, throws.

/** A Node of a rollout stage, with what it declares and what the stage lists of that. */
export type ListedNode = {
  readonly composed: Composed;
  readonly declared: ReadonlyMap<string, Declaration>;
  /** The entries that list each declaration, by its thing, as `listEntry` writes them. */
  readonly listed: ReadonlyMap<string, readonly string[]>;
};

export type ListedStage = {
  readonly procedure: string;
  readonly stage: string;
  readonly entries: readonly RolloutEntry[];
  /** The Nodes the stage selects, in order of name. */
  readonly nodes: ReadonlyMap<string, ListedNode>;
};

/** An entry as a message and a release give it, such as `use service`. */
export const listEntry = ({ kind, name }: RolloutEntry): string => `${kind} ${name}`;

/** Names a stage for a person. */
export const stageOf = ({ procedure, stage }: Pick<ListedStage, 'procedure' | 'stage'>): string =>
  `stage ${stage} of procedure ${procedure}`;

/** A Node of a rollout stage does not compose, so what the stage lists on it cannot be told. */
export class StageNodeError extends FatalError {
  static override readonly code = 'stage-node-not-composed';
  static override readonly exitCode = EX_DATAERR;

  constructor(stage: Pick<ListedStage, 'procedure' | 'stage'>, node: string, cause: unknown) {
    super(
      `${stageOf(stage)} selects ${node}, which does not compose: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = 'StageNodeError';
  }
}

const lists = ({ kind, name }: RolloutEntry, declaration: Declaration): boolean =>
  kind === 'use'
    ? declaration.uses.includes(name)
    : declaration.kind === kind && declaration.name === name;

/** The refusal of each procedure's file by another ending, which would be no procedure and hold nothing. */
export async function otherEndings(repo: string): Promise<InvalidFleetFileError[]> {
  const files = await readdir(join(repo, procedureFolder)).catch(() => []);
  return files
    .filter((file) => file.endsWith('.yml'))
    .toSorted()
    .map(
      (file) =>
        new InvalidFleetFileError(`${procedureFolder}/${file}`, [
          `a procedure's file ends in .yaml. Name it ${file.replace(/\.yml$/u, '.yaml')}`,
        ]),
    );
}

/**
 * What `readRollouts` reads, with the first error of each procedure in place of a throw, so that one
 * procedure's mistake hides no other's. A file that does not read still throws.
 */
export async function collectRollouts(
  repo: string,
  known: ReadonlyMap<string, Composed> = new Map(),
): Promise<{ stages: ListedStage[]; errors: { procedure: string; error: unknown }[] }> {
  const names = await procedureNames(repo);
  const [misnamed] = await otherEndings(repo);
  if (misnamed !== undefined) {
    throw misnamed;
  }
  const procedures = await Promise.all(names.map(async (name) => loadProcedure(repo, name)));
  const rollouts = procedures.flatMap(({ name, stages }) =>
    stages.filter(isRollout).map((stage) => ({ procedure: name, stage })),
  );
  if (rollouts.length === 0) {
    return { errors: [], stages: [] };
  }
  const fleet = await loadFleet(repo);
  const nodes = new Map<string, Promise<Omit<ListedNode, 'listed'>>>();
  const nodeOf = (host: Parameters<typeof compose>[1]) => {
    const reading =
      nodes.get(host.name) ??
      (async () => {
        const composed = known.get(host.name) ?? (await compose(repo, host));
        return { composed, declared: await declarations(composed) };
      })();
    nodes.set(host.name, reading);
    return reading;
  };
  // The stage that lists each declaration of each Node, to refuse a second one.
  const taken = new Map<string, Map<string, string>>();
  const found: ListedStage[] = [];
  const read = async ({ procedure, stage }: (typeof rollouts)[number]) => {
    const { name, rollout: entries } = stage;
    const at = { procedure, stage: name };
    const refuse = (entry: RolloutEntry, problem: string) =>
      new InvalidFleetFileError(`${procedureFolder}/${procedure}.yaml`, [
        `stage ${name}, rollout entry ${listEntry(entry)}: ${problem}`,
      ]);
    const unseen = new Set(entries);
    const selected = new Map<string, ListedNode>();
    for (const host of stageNodes(fleet, procedure, stage)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the Nodes are refused in order.
      const node = await nodeOf(host).catch((error: unknown) => {
        throw new StageNodeError(at, host.name, error);
      });
      const listed = new Map<string, string[]>();
      const already = taken.get(host.name) ?? new Map<string, string>();
      taken.set(host.name, already);
      const take = (entry: RolloutEntry, key: string, what: string) => {
        const other = already.get(key);
        if (other !== undefined && other !== stageOf(at)) {
          throw refuse(
            entry,
            `${what} on ${host.name} is also listed by ${other}. List it in one stage of one procedure`,
          );
        }
        already.set(key, stageOf(at));
      };
      for (const entry of entries) {
        // The entry lists what it names for this Node even while the Node does not declare it.
        take(entry, listEntry(entry), listEntry(entry));
        for (const declaration of node.declared.values()) {
          if (!lists(entry, declaration)) {
            continue;
          }
          unseen.delete(entry);
          const { kind, name: declaredName, thing } = declaration;
          take(entry, thing, `${kind} ${declaredName}`);
          if (kind === 'package' && declaration.value.autoUpdate === true) {
            throw refuse(
              entry,
              `package ${declaredName} sets autoUpdate: true on ${host.name}, which lets the Node choose when it upgrades, and a rollout gives that choice to the stage. Take off one of them`,
            );
          }
          listed.set(thing, [...(listed.get(thing) ?? []), listEntry(entry)]);
        }
      }
      selected.set(host.name, { ...node, listed });
    }
    const [missing] = unseen;
    if (missing !== undefined) {
      throw refuse(
        missing,
        `no Node of the stage declares it, so it would hold nothing. Correct the name, or take the entry off the list`,
      );
    }
    found.push({ ...at, entries, nodes: selected });
  };
  const errors = new Map<string, unknown>();
  for (const rollout of rollouts) {
    if (errors.has(rollout.procedure)) {
      continue;
    }
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the stages are refused in order.
      await read(rollout);
    } catch (error) {
      errors.set(rollout.procedure, error);
    }
  }
  return {
    errors: [...errors].map(([procedure, error]) => ({ error, procedure })),
    stages: found,
  };
}

/**
 * Every rollout stage of every procedure, with what it lists on each of its Nodes. `known` holds
 * compositions the caller already has, by Node, which this uses in place of its own. Throws while a
 * procedure's file cannot be read or a rollout stage breaks a rule, naming the file, the stage and
 * the entry, and while a Node of a rollout stage does not compose, naming the stage and the Node.
 */
export async function readRollouts(
  repo: string,
  known: ReadonlyMap<string, Composed> = new Map(),
): Promise<ListedStage[]> {
  const { errors, stages } = await collectRollouts(repo, known);
  const [first] = errors;
  if (first !== undefined) {
    throw first.error;
  }
  return stages;
}
