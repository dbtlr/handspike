import { scriptData } from '../capture/sources/scripts.js';
import { operation } from '../formula/formula.js';
import { scriptDigest, scriptStep, scriptThing } from '../formulas/scripts.js';
import { dependencies } from '../layers/scripts.js';
import type { Script } from '../layers/scripts.js';
import { observed } from './types.js';
import type { Planner, Change } from './types.js';

const requires = (step: Script) => [
  ...new Set(dependencies(step).map((input) => scriptThing(input.step))),
];

export const scriptsPlanner: Planner = {
  provider: 'scripts',
  async plan({ scripts }, observations, _home, finishingRun, discovered) {
    const data = observed<unknown>(observations, 'scripts');
    const { steps: current, markers } =
      data === undefined ? { steps: [], markers: [] } : scriptData.parse(data);
    const seen = new Map(current.map((row) => [row.thing, row]));
    // Keep the digest and the operation on the same version 1 shape.
    const steps = [...scripts.values()].map(({ needsFacts: _facts, ...step }) => {
      // An explicit default must still work with a version 1 Agent.
      if (step.elevation === 'user') {
        delete step.elevation;
      }
      return step;
    });
    const needed = new Set<string>();
    // A changed producer can change its consumers. Visit those downstream first,
    // then include all the checks they need to obtain live inputs in this run.
    for (const step of steps) {
      const id = scriptThing(step.name);
      const row = seen.get(id);
      if (
        discovered?.get(id) === scriptStep.name ||
        row?.status !== 'settled' ||
        row.digest !== scriptDigest(step) ||
        (row.verifiedIn !== undefined && row.verifiedIn !== finishingRun) ||
        requires(step).some((dependency) => needed.has(dependency))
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
    for (const step of steps.toReversed()) {
      if (needed.has(scriptThing(step.name))) {
        for (const id of requires(step)) {
          needed.add(id);
        }
      }
    }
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
    for (const step of steps) {
      if (!needed.has(scriptThing(step.name))) {
        continue;
      }
      const op = operation(scriptStep, step, requires(step));
      changes.push({
        provider: 'scripts',
        action: step.state === 'absent' ? 'remove' : seen.has(op.id) ? 'update' : 'install',
        item: step.name,
        detail: scriptStep.describe(step),
        ...(changed.has(op.id)
          ? {}
          : { recheckOnly: seen.get(op.id)?.verifiedIn ? 'proof' : 'input' }),
        op,
      });
    }
    return changes;
  },
};
