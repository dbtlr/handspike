import type { Executor } from '../executor/executor.js';
import { keep, recheck } from './drift.js';
import type { Rechecked } from './drift.js';
import type { Formula } from './formula.js';

// For tests of a formula's drift part (ADR-0032): what a completed operation keeps, and how the
// thing fares when it is checked again.

/**
 * The recorded form a completed operation with these inputs keeps on a Node whose home folder is
 * `home`, a placeholder by default; throws when it keeps none.
 */
export function recordOf<Inputs, Found>(
  formula: Formula<Inputs, Found>,
  inputs: Inputs,
  found: Found,
  home = '/home/user',
): unknown {
  const kept = keep(formula, formula.inputs.parse(inputs), found, home);
  if (kept.kind !== 'record') {
    throw new Error(`${formula.name} kept no recorded form: ${JSON.stringify(kept)}`);
  }
  return kept.recorded;
}

/** How a thing with this recorded form fares when checked again through `executor`. */
export async function recheckOf<Inputs, Found>(
  formula: Formula<Inputs, Found>,
  executor: Executor,
  recorded: unknown,
): Promise<Rechecked> {
  const [result] = await recheck(
    new Map([[formula.name, formula as Formula]]),
    executor,
    [
      {
        thing: `${formula.name}:thing`,
        formula: formula.name,
        formulaVersion: formula.version,
        recorded,
      },
    ],
    { detailLength: 512 },
  );
  return result!;
}
