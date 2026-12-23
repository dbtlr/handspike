import { z } from 'zod';

import { logIdentitySchema, nodeIdentitySchema, runIdentitySchema } from './identity.js';
import { operationIdentitySchema } from './run-entry.js';

export const networkBarrier = z.strictObject({
  operation: operationIdentitySchema,
  run: runIdentitySchema,
});
export type NetworkBarrier = z.infer<typeof networkBarrier>;

// A live barrier belongs to the run. Recovery instead binds a new proof to one connection.
export const networkCall = z.discriminatedUnion('action', [
  networkBarrier.extend({ action: z.enum(['check', 'continue', 'fail-agent', 'fail-ssh']) }),
  networkBarrier.extend({ action: z.literal('recover'), proof: z.uuid() }),
  networkBarrier.extend({
    action: z.literal('release'),
    log: logIdentitySchema,
    proof: z.uuid(),
    sequence: z.int().nonnegative(),
  }),
]);
export type NetworkCall = z.infer<typeof networkCall>;
export const networkAnswer = networkBarrier
  .loose()
  .extend({ action: z.string(), node: nodeIdentitySchema });
export const networkTimeoutMs = 60_000;

export const networkFailure = {
  agent:
    'The fresh Agent connection or Hub call failed or timed out. Check connectivity, the pairing and the installed versions.',
  change: 'The network change did not finish or could not be verified.',
  ssh: 'The fresh SSH login or identity check failed. Verify the route, pinned keys and login account.',
  unrecorded:
    'The Agent holds after a network change that this Hub did not record, as after a restored Hub database or a new pairing.',
};
export function recoveryAdvice(node: string) {
  return `Repair or revert the change outside Handspike, correct the recipe, then run handspike-hub node verify-network ${node} and approve a fresh plan with --digest.`;
}
