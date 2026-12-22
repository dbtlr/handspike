import { operation } from '@handspike/engine/formula/formula.js';
import type { Operation } from '@handspike/engine/formula/formula.js';
import {
  scriptOutputs,
  scriptOutputsThing,
  scriptStep,
} from '@handspike/engine/formulas/scripts.js';
import { dependencies, scriptInputs } from '@handspike/engine/layers/scripts.js';
import type { Change } from '@handspike/engine/plan/types.js';

/** The steps whose outputs `op` takes. */
function producersOf(op: Operation): string[] {
  const step = scriptInputs.safeParse(op.inputs);
  return step.success ? dependencies(step.data).map((input) => input.step) : [];
}

/**
 * `changes` with each settled step that `instead` names read, not run. The plan holds such a step
 * only to check it again for its consumers, and `scripts.step` would run its apply if it no longer
 * holds. A consumer that takes an output waits for a read of it, which runs the step's check alone.
 * One that only waited for the step finds it settled. A step kept only to renew its one-run evidence is
 * left out.
 */
export function readInstead(
  changes: readonly Change[],
  instead: (op: Operation) => boolean,
): Change[] {
  const read = new Map(
    changes.flatMap(({ op, recheckOnly }) =>
      op?.formula === scriptStep.name && recheckOnly === 'input' && instead(op)
        ? [[op.id, scriptInputs.parse(op.inputs)] as const]
        : [],
    ),
  );
  const left = new Set(
    changes.flatMap(({ op, recheckOnly }) =>
      op && recheckOnly === 'proof' && instead(op) ? [op.id] : [],
    ),
  );
  if (read.size === 0 && left.size === 0) {
    return [...changes];
  }
  const taken = new Set<string>();
  const connected = changes.map((change): Change => {
    const { op } = change;
    if (op === undefined) {
      return change;
    }
    const producers = producersOf(op);
    const settled: string[] = [];
    const requires = op.requires.flatMap((id) => {
      const step = read.get(id);
      if (step === undefined) {
        settled.push(...(left.has(id) ? [id] : []));
        return left.has(id) ? [] : [id];
      }
      if (producers.includes(step.name)) {
        taken.add(id);
        return [scriptOutputsThing(step.name)];
      }
      settled.push(id);
      return [];
    });
    const step = read.get(op.id);
    return {
      ...change,
      op: step === undefined ? { ...op, requires } : operation(scriptOutputs, step, requires),
      satisfied: [...(change.satisfied ?? []), ...settled],
    };
  });
  return connected.filter((_, index) => {
    const id = changes[index]!.op?.id;
    return id === undefined || (!left.has(id) && (!read.has(id) || taken.has(id)));
  });
}
