import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { z } from 'zod';

import { updateStore } from '../database/updates.js';
import type { BringOutcome, UpdateRunner } from './runner.js';

// The operator's ask that ends step 3, as the serving Hub runs it for
// `node update`: step 1 with a new attempt, then step 2 when step 1 fails, through the update
// runner `serve` built, under the Node's update lock.

const attemptOutcomeSchema = z.enum(['succeeded', 'failed', 'unreached', 'stopped']);

/** One attempt at step 1 or step 2, as `node update` writes it. */
const attemptSchema = z.object({
  attempt: z.string(),
  detail: z.string().nullable(),
  outcome: attemptOutcomeSchema.nullable(),
  step: z.literal([1, 2]),
});

/** What the steps came to, as `node update` writes it to stdout. */
export const nodeUpdateResultSchema = z.object({
  /** The attempts this ask made, in order. */
  attempts: z.array(attemptSchema),
  node: nodeIdentitySchema,
  /** Where the Node stands once the steps ended, or null when none ran. */
  state: z.enum(['step-1', 'step-2', 'operator', 'offline', 'current']).nullable(),
  /** The Hub's version, which the steps bring the Node to. */
  version: z.string(),
});

export type NodeUpdateResult = z.infer<typeof nodeUpdateResultSchema>;

/**
 * How the operator's ask ended: `current` with the result and a line for the operator, `failed`
 * with the result and why the Node is not at the version, or `not-started` with why no step ran.
 */
export const operatorUpdateAnswerSchema = z.discriminatedUnion('outcome', [
  z.object({ message: z.string(), outcome: z.literal('current'), result: nodeUpdateResultSchema }),
  z.object({ message: z.string(), outcome: z.literal('failed'), result: nodeUpdateResultSchema }),
  z.object({ message: z.string(), outcome: z.literal('not-started') }),
]);

export type OperatorUpdateAnswer = z.infer<typeof operatorUpdateAnswerSchema>;

// Why no step ran, or `undefined` when one did.
const notStarted = (node: NodeIdentity, outcome: BringOutcome): string | undefined => {
  if (outcome.kind !== 'skipped') {
    return undefined;
  }
  switch (outcome.reason) {
    case 'network-downgrade': {
      return `A downgrade could lose the network hold on ${node}. Restore a matching Hub or install a compatible Agent manually, preserving its state folder. Then verify again.`;
    }
    case 'network-held': {
      return `Network work holds ${node}. Only an operator can repair a version mismatch over a live Agent connection. Check node activity and run node verify-network after repair.`;
    }
    case 'not-paired': {
      return `${node} is not paired, or its pairing was revoked: pairing it brings it to the Hub's version.`;
    }
    case 'to-pair-again': {
      return `The Hub holds no Hub credential for ${node}: pair it again with node approve or node adopt, and the Hub then brings it to its version.`;
    }
    case 'paired-again': {
      return `${node} was paired again while a step ran, so the Hub starts over with the Agent that is paired now.`;
    }
    case 'under-way': {
      return `The steps that bring ${node} to the Hub's version are under way; wait for them to end.`;
    }
    case 'run-under-way': {
      return `${node} is working on a run, and an update would restart its Agent part way. Try again once the run has ended: handspike-hub node activity ${node} shows it.`;
    }
    case 'push-under-way': {
      return `A push to ${node} is under way; try again once it has ended.`;
    }
    default: {
      return `No step ran for ${node}: ${outcome.reason}.`;
    }
  }
};

/**
 * The operator's ask for a Node, over the Hub's database and `runner`, which brings Nodes to
 * `version`. It answers once the steps end, with the attempts the ask made.
 */
export function operatorUpdate(
  database: Database,
  runner: Pick<UpdateRunner, 'bring'>,
  version: string,
): (node: NodeIdentity) => Promise<OperatorUpdateAnswer> {
  return async (node) => {
    const updates = updateStore(database);
    const before = new Set(updates.attempts(node).map((each) => each.attempt));
    const outcome = await runner.bring(node, 'operator');
    const refused = notStarted(node, outcome);
    if (refused !== undefined) {
      return { message: refused, outcome: 'not-started' };
    }
    const made = updates.attempts(node).filter((each) => !before.has(each.attempt));
    const result: NodeUpdateResult = {
      attempts: made.map((each) => ({
        attempt: each.attempt,
        detail: each.ended?.detail ?? null,
        outcome: each.ended?.outcome ?? null,
        step: each.step,
      })),
      node,
      state: updates.get(node)?.state ?? null,
      version,
    };
    if (outcome.kind === 'current') {
      return {
        message: `${node} is at ${version}, through step ${String(outcome.step)}.`,
        outcome: 'current',
        result,
      };
    }
    return {
      message:
        outcome.kind === 'operator' || outcome.kind === 'offline'
          ? `${node} is not at ${version}: ${outcome.failures.join(' ')}`
          : `${node} is not at ${version}: the steps stopped.`,
      outcome: 'failed',
      result,
    };
  };
}
