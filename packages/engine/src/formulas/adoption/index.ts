import type { Formula } from '../../formula/formula.js';
import { accessAuthorizedKeys } from './authorized-keys.js';
import { accessSudo } from './sudo.js';

/**
 * The formulas the Hub carries out over SSH to make a machine a Node (ADR-0033), by name. They are
 * not the Agent's own formulas (`builtInFormulas`): the Agent neither holds nor reports them.
 */
export const adoptionFormulas: ReadonlyMap<string, Formula> = new Map(
  [accessAuthorizedKeys, accessSudo].map((f): [string, Formula] => [f.name, f as Formula]),
);
