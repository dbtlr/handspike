import { canonicalJson } from '@handspike/api/json.js';

import type { NodePlan } from './plan.js';

/**
 * A plan's digest (ADR-0046): the SHA-256, in lowercase hexadecimal, of the canonical JSON of what
 * the push would carry and what it would leave out: the Node, the state the plan was made from,
 * each operation to send with its inputs in the order of the run, and each operation held back
 * with its reason. It leaves out what can differ between two plans of the same state and
 * configuration, such as when the plan was made, and what is derived, such as the descriptions and
 * the changes, so two such plans have one digest.
 */
export function planDigest(plan: NodePlan): string {
  const covered = {
    basis: plan.basis,
    held: plan.held.map(({ id, reason, needsSudo, elevation, checkAs }) => ({
      checkAs: checkAs ?? null,
      elevation: elevation ?? null,
      id,
      needsSudo: needsSudo ?? null,
      reason,
    })),
    node: plan.node,
    run: plan.run.map(({ operation, needsSudo, needsFacts }) => ({
      needsFacts: needsFacts ?? [],
      needsSudo: needsSudo ?? null,
      operation,
    })),
    sudo: plan.sudo === true,
  };
  return new Bun.CryptoHasher('sha256').update(canonicalJson(covered, 'plan')).digest('hex');
}
