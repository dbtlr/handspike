import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { inventoryRefreshTimeoutMs } from '@handspike/api/inventory.js';
import type { AgentCalls } from '@handspike/service/hub-connections.js';
import { z } from 'zod';

import { hubCredentials } from '../database/hub-credentials.js';
import { readInventory, storedInventorySchema } from '../database/inventory.js';

// The inventory refresh (ADR-0049, ADR-0054), as the serving Hub makes it for `node inventory
// --refresh`: the `inventory` call over the Node's Agent connection asks the Agent to inspect now,
// and the refresh answers once the Agent has, with the inventory the Hub recorded for the Node's
// current pairing after the ask.

/** How a refresh ended: the inventory recorded for it, or why there is none, in one sentence. */
export const inventoryRefreshAnswerSchema = z.discriminatedUnion('outcome', [
  z.object({ inventory: storedInventorySchema, outcome: z.literal('refreshed') }),
  z.object({ detail: z.string(), outcome: z.literal('unavailable') }),
]);

export type InventoryRefreshAnswer = z.infer<typeof inventoryRefreshAnswerSchema>;

const unavailable = (detail: string): InventoryRefreshAnswer => ({
  detail,
  outcome: 'unavailable',
});

// The sequence the Agent named for the inspection it published, or `undefined` for none.
const sequenceOf = (body: unknown): number | undefined => {
  const sequence =
    typeof body === 'object' && body !== null && 'sequence' in body ? body.sequence : undefined;
  return typeof sequence === 'number' && Number.isSafeInteger(sequence) ? sequence : undefined;
};

/**
 * The refresh over the Hub's database and its Agent connections `calls`. It reads the Hub
 * credential and the inventory held, then ends that read before the call, since the Hub records the
 * publication while the call waits for at most `timeoutMs`, 105 seconds unless a test shortens it.
 * The call is answered 200 with the `sequence` the Agent published, or 503 when it could not
 * inspect. It answers `refreshed` only with a publication recorded for the same pairing, newer
 * than the one held before the call and at least as new as the sequence the Agent named.
 */
export function inventoryRefresher(
  database: Database,
  calls: Pick<AgentCalls, 'call'>,
  timeoutMs = inventoryRefreshTimeoutMs,
): (node: NodeIdentity) => Promise<InventoryRefreshAnswer> {
  const credentials = hubCredentials(database);
  return async (node) => {
    const { credential, previous } = database
      .transaction(() => ({
        credential: credentials.get(node),
        previous: readInventory(database, node)?.sequence ?? 0,
      }))
      .deferred();
    if (!credential) {
      return unavailable(`Pair ${node} before requesting an inventory.`);
    }

    const got = await calls.call(node, 'inventory', undefined, { timeoutMs });
    if (got.kind === 'not-reached') {
      return unavailable(
        `The Hub could not reach the Agent of ${node}: it has no Agent connection open for calls. Check that the Agent is running and try again.`,
      );
    }
    if (got.kind === 'no-answer') {
      return unavailable(`The Agent of ${node} did not answer. Check the Agent and try again.`);
    }
    if (got.status !== 200) {
      return unavailable(
        `The Agent of ${node} could not refresh its inventory (status ${got.status}). Check the Agent and Hub services.`,
      );
    }

    const sequence = sequenceOf(got.body);
    const current = database
      .transaction(() =>
        credentials.get(node) === credential ? readInventory(database, node) : undefined,
      )
      .deferred();
    if (
      !current ||
      current.failedAt !== undefined ||
      sequence === undefined ||
      sequence <= previous ||
      current.sequence < sequence
    ) {
      return unavailable(
        `The Hub did not record a fresh inventory for the current pairing of ${node}. Check the Hub service and try again.`,
      );
    }
    return { inventory: current, outcome: 'refreshed' };
  };
}
