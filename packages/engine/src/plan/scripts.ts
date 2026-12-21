import { scriptData } from '../capture/sources/scripts.js';
import { operation } from '../formula/formula.js';
import {
  scriptDigest,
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
  async plan(composed, observations, _home, finishingRun, discovered) {
    const { scripts } = composed;
    const data = observed<unknown>(observations, 'scripts');
    const { steps: current, markers } =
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
    // Verified absence leaves nothing to retire. A refused check leaves a marker.
    const monitored = new Set(markers);
    for (const row of current) {
      if (row.verifiedIn === undefined) {
        monitored.add(row.thing);
      }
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
