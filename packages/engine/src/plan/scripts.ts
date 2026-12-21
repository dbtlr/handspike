import { scriptData } from '../capture/sources/scripts.js';
import type { ScriptObservation } from '../capture/sources/scripts.js';
import { operation } from '../formula/formula.js';
import {
  scriptDigest,
  scriptMove,
  scriptMoveThing,
  scriptOutputs,
  scriptOutputsThing,
  scriptStep,
  scriptThing,
} from '../formulas/scripts.js';
import { dependencies } from '../layers/scripts.js';
import type { Script } from '../layers/scripts.js';
import { requiredOperation } from './files.js';
import { observed } from './types.js';
import type { Planner, Change } from './types.js';

type Step = Omit<
  Script,
  'needsFacts' | 'prerequisites' | 'packagePrerequisites' | 'nativePrerequisites'
>;

/**
 * Each script operation's requirements, and the producers of each step: the steps whose outputs
 * it takes, and its `prerequisites`, the steps a reference made it wait for.
 * An absent step with absent consumers gets a read of its outputs (`scripts.outputs`), which
 * supplies those consumers in place of its own operation, so their downs run before its down.
 */
function scriptGraph(
  steps: readonly Step[],
  prerequisites: ReadonlyMap<string, readonly string[]>,
) {
  const byName = new Map(steps.map((step) => [step.name, step]));
  const producersOf = (step: Step) => [
    ...new Set([
      ...dependencies(step).map((input) => input.step),
      ...(prerequisites.get(step.name) ?? []),
    ]),
  ];
  const absentConsumers = new Map<string, string[]>();
  for (const step of steps) {
    if (step.state !== 'absent') {
      continue;
    }
    for (const producer of producersOf(step)) {
      if (byName.get(producer)?.state === 'absent') {
        absentConsumers.set(producer, [...(absentConsumers.get(producer) ?? []), step.name]);
      }
    }
  }
  const supplier = (name: string) =>
    absentConsumers.has(name) ? scriptOutputsThing(name) : scriptThing(name);
  const requires = new Map<string, string[]>();
  for (const step of steps) {
    const supplied = producersOf(step).map(supplier);
    const consumers = absentConsumers.get(step.name);
    if (consumers !== undefined) {
      requires.set(scriptOutputsThing(step.name), supplied);
      // The consumers' downs need the step still there, and a failed one keeps it there.
      requires.set(scriptThing(step.name), [...supplied, ...consumers.map(scriptThing)]);
    } else {
      requires.set(scriptThing(step.name), supplied);
    }
  }
  return { producersOf, requires };
}

/** The step as it would be declared under `name`, with each producer under the name `nameOf` gives. */
function renamed(step: Step, name: string, nameOf: (producer: string) => string): Step {
  const inputs = Object.fromEntries(
    Object.entries(step.inputs).map(([key, input]) => [
      key,
      typeof input === 'string' ? input : { ...input, step: nameOf(input.step) },
    ]),
  );
  return { ...step, name, inputs };
}

type Moved = ReadonlyMap<string, ScriptObservation & { readonly name: string }>;

/**
 * The steps whose kept check moves to a new name, each by its new name with the check kept under
 * its old one. A step moves when no check is kept under its name, and its declaration, given an
 * old name and its producers their old names, has the digest of a check kept under a name no
 * longer declared. Producers come before their consumers in `steps`, so pairing again after each
 * round lets a consumer of a moved producer move too. A pairing is made only when the step and the
 * kept check each have exactly one candidate, and every pairing is checked again under the final
 * names: one that turns out ambiguous is dropped, with both its names, and pairing starts over.
 */
function pairMoves(
  steps: readonly Step[],
  rows: readonly ScriptObservation[],
  markers: readonly string[],
): Moved {
  const prefix = `${scriptStep.name}:`;
  const declared = new Set(steps.map(({ name }) => name));
  const kept = new Set([...rows.map(({ thing }) => thing), ...markers]);
  const leaving = rows.flatMap((row) => {
    const name = row.thing.slice(prefix.length);
    return row.verifiedIn === undefined && row.thing.startsWith(prefix) && !declared.has(name)
      ? [{ ...row, name }]
      : [];
  });
  const arriving = steps.filter(
    (step) => step.state === 'present' && !kept.has(scriptThing(step.name)),
  );
  const excluded = new Set<string>();
  for (;;) {
    const moved = new Map<string, (typeof leaving)[number]>();
    const oldName = (name: string) => moved.get(name)?.name ?? name;
    // Each step's candidates among the checks no longer declared, under the names so far.
    const candidates = (step: Step) =>
      leaving.filter(
        (row) =>
          !excluded.has(row.thing) && scriptDigest(renamed(step, row.name, oldName)) === row.digest,
      );
    const unique = (pairs: readonly (readonly [Step, typeof leaving])[]) => {
      const claims = new Map<string, number>();
      for (const [, found] of pairs) {
        for (const row of found) {
          claims.set(row.thing, (claims.get(row.thing) ?? 0) + 1);
        }
      }
      return pairs.flatMap(([step, found]) =>
        found.length === 1 && claims.get(found[0]!.thing) === 1
          ? [[step.name, found[0]!] as const]
          : [],
      );
    };
    // A round pairs the steps not yet moved with the checks not yet taken.
    const round = () => {
      const taken = new Set([...moved.values()].map(({ thing }) => thing));
      return unique(
        arriving
          .filter(({ name }) => !excluded.has(name) && !moved.has(name))
          .map(
            (step) => [step, candidates(step).filter(({ thing }) => !taken.has(thing))] as const,
          ),
      );
    };
    for (let found = round(); found.length > 0; found = round()) {
      for (const [name, row] of found) {
        moved.set(name, row);
      }
    }
    const final = unique(
      arriving
        .filter(({ name }) => !excluded.has(name))
        .map((step) => [step, candidates(step)] as const),
    );
    const ambiguous = [...moved].filter(
      ([name, row]) => !final.some(([other, found]) => other === name && found.thing === row.thing),
    );
    if (ambiguous.length === 0) {
      return moved;
    }
    for (const [name, row] of ambiguous) {
      excluded.add(name).add(row.thing);
    }
  }
}

/** Every id `ids` require, directly or through others, with `ids` themselves. */
function closure(ids: Iterable<string>, requires: ReadonlyMap<string, readonly string[]>) {
  const all = new Set<string>();
  const visit = (id: string) => {
    if (all.has(id)) {
      return;
    }
    all.add(id);
    for (const required of requires.get(id) ?? []) {
      visit(required);
    }
  };
  for (const id of ids) {
    visit(id);
  }
  return all;
}

/**
 * `ids` in an order where each comes after what it requires, keeping the order of the steps where
 * the requirements allow. Each read comes before the operations of its consumers, and its step's
 * own operation comes after them.
 */
function runOrder(ids: readonly string[], requires: ReadonlyMap<string, readonly string[]>) {
  const included = new Set(ids);
  const ordered: string[] = [];
  const placed = new Set<string>();
  const visit = (id: string) => {
    if (placed.has(id)) {
      return;
    }
    placed.add(id);
    for (const required of requires.get(id) ?? []) {
      if (included.has(required)) {
        visit(required);
      }
    }
    ordered.push(id);
  };
  for (const id of ids) {
    visit(id);
  }
  return ordered;
}

export const scriptsPlanner: Planner = {
  provider: 'scripts',
  async plan(composed, observations, _home, finishingRun, discovered, holds) {
    const { scripts } = composed;
    const data = observed<unknown>(observations, 'scripts');
    const { steps: current, markers = [] } =
      data === undefined ? { steps: [], markers: [] } : scriptData.parse(data);
    const seen = new Map(current.map((row) => [row.thing, row]));
    // Keep the digest and the operation on the shape version 1 read, so a digest kept by an
    // earlier version still matches the same declaration.
    // Prerequisites become operation requirements. The Agent never receives them as a field.
    const prerequisites = new Map(
      [...scripts.values()].map((step) => [step.name, step.prerequisites ?? []]),
    );
    // A step waits for the operation of each package, file, link and key a reference made it wait
    // for. Another planner plans that operation, so a run without it drops the requirement.
    const placedOperations = new Map(
      [...scripts.values()].map((step) => [
        step.name,
        [
          ...(step.packagePrerequisites ?? []).map(
            (key) => ({ step: key, kind: 'package' }) as const,
          ),
          ...(step.nativePrerequisites ?? []),
        ].map((each) => requiredOperation(composed, each)),
      ]),
    );
    const steps = [...scripts.values()].map(
      ({
        needsFacts: _facts,
        prerequisites: _after,
        packagePrerequisites: _packages,
        nativePrerequisites: _natives,
        ...step
      }) => {
        // An explicit default keeps that shape.
        if (step.elevation === 'user') {
          delete step.elevation;
        }
        return step;
      },
    );
    const { producersOf, requires } = scriptGraph(steps, prerequisites);
    // A step that only changed its name keeps its check, and how it fared, under the new name. An
    // Agent that cannot move a check retires it and checks the step again under the new name.
    const moved: Moved =
      holds?.(scriptMove) === true ? pairMoves(steps, current, markers) : new Map();
    const byName = new Map(steps.map((step) => [step.name, step]));
    const moveId = (name: string) => scriptMoveThing(moved.get(name)!.name, name);
    for (const [name, row] of moved) {
      const thing = scriptThing(name);
      seen.set(thing, { ...row, digest: scriptDigest(byName.get(name)!), thing });
    }
    const needed = new Set<string>();
    // A changed producer can change its consumers, so visit producers first.
    for (const step of steps) {
      const id = scriptThing(step.name);
      const row = seen.get(id);
      if (
        discovered?.get(id) === scriptStep.name ||
        row?.status !== 'settled' ||
        row.digest !== scriptDigest(step) ||
        (row.verifiedIn !== undefined && row.verifiedIn !== finishingRun) ||
        producersOf(step).some((producer) => needed.has(scriptThing(producer)))
      ) {
        needed.add(id);
      }
    }
    const changed = new Set(needed);
    // A retry must renew all one-run checks together. Otherwise two removals,
    // one of which failed, would take turns invalidating each other's proof.
    if (needed.size) {
      for (const row of current) {
        if (row.verifiedIn) {
          needed.add(row.thing);
        }
      }
    }
    // Include every check the needed ones require to obtain live inputs in this run.
    const included = closure(
      [...needed].filter((id) => requires.has(id)),
      requires,
    );
    const changes: Change[] = [];
    for (const [name, row] of moved) {
      const step = byName.get(name)!;
      const move = { from: { name: row.name, digest: row.digest }, step };
      changes.push({
        provider: 'scripts',
        action: 'move',
        item: name,
        detail: scriptMove.describe(move),
        op: operation(
          scriptMove,
          move,
          producersOf(step)
            .filter((producer) => moved.has(producer))
            .map(moveId),
        ),
      });
    }
    // Verified absence leaves nothing to retire. A refused check leaves a marker. A moved check
    // is kept under its new name.
    const monitored = new Set(markers);
    for (const row of current) {
      if (row.verifiedIn === undefined) {
        monitored.add(row.thing);
      }
    }
    for (const row of moved.values()) {
      monitored.delete(row.thing);
    }
    for (const thing of monitored) {
      if (!thing.startsWith(`${scriptStep.name}:`)) {
        continue;
      }
      const name = thing.slice(scriptStep.name.length + 1);
      if (!scripts.has(name)) {
        const withdrawal = { name, retire: true } as const;
        changes.push({
          provider: 'scripts',
          action: 'remove',
          item: name,
          detail: scriptStep.describe(withdrawal),
          op: operation(scriptStep, withdrawal),
        });
      }
    }
    const byId = new Map(
      steps.flatMap((step) => [
        [scriptOutputsThing(step.name), step] as const,
        [scriptThing(step.name), step] as const,
      ]),
    );
    const ids = steps.flatMap((step) =>
      [scriptOutputsThing(step.name), scriptThing(step.name)].filter((id) => included.has(id)),
    );
    for (const id of runOrder(ids, requires)) {
      const step = byId.get(id)!;
      if (id === scriptOutputsThing(step.name)) {
        changes.push({
          provider: 'scripts',
          action: 'remove',
          item: step.name,
          detail: scriptOutputs.describe(step),
          recheckOnly: 'input',
          op: operation(scriptOutputs, step, requires.get(id)),
        });
        continue;
      }
      const placed = placedOperations.get(step.name) ?? [];
      const op = operation(scriptStep, step, [
        ...(requires.get(id) ?? []),
        ...placed.map((each) => each.id),
        ...(moved.has(step.name) ? [moveId(step.name)] : []),
      ]);
      changes.push({
        provider: 'scripts',
        action: step.state === 'absent' ? 'remove' : seen.has(op.id) ? 'update' : 'install',
        item: step.name,
        detail: scriptStep.describe(step),
        ...(changed.has(op.id)
          ? {}
          : { recheckOnly: seen.get(op.id)?.verifiedIn ? 'proof' : 'input' }),
        op,
        ...(placed.length
          ? { plannedBy: Object.fromEntries(placed.map((each) => [each.id, each.planner])) }
          : {}),
      });
    }
    return changes;
  },
};
