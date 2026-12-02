import type { Formula } from '@handspike/engine/formula/formula.js';
import { adoptionFormulas as accessAndAgent } from '@handspike/engine/formulas/adoption/index.js';
import { handspikeBinary } from '@handspike/engine/formulas/handspike.js';

/**
 * The formulas the Hub carries out adoption with: the access and Agent formulas, which no Agent
 * holds, and the built-in one that places a handspike binary, for the Agent's own copy.
 */
export const adoptionFormulas: ReadonlyMap<string, Formula> = new Map<string, Formula>([
  ...accessAndAgent,
  [handspikeBinary.name, handspikeBinary],
]);
