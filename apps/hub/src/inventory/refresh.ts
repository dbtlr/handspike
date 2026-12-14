import type { Database } from 'bun:sqlite';

import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { inventoryRefreshTimeoutMs, inventorySequenceHeader } from '@handspike/api/inventory.js';
import { inventoryPath } from '@handspike/api/paths.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';
import { z } from 'zod';

import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { readInventory, storedInventorySchema } from '../database/inventory.js';

// The inventory refresh (ADR-0049), as the serving Hub makes it for `node inventory --refresh`: it
// asks the Node's Agent to inspect now, and answers once the Agent has, with the inventory the
// Hub recorded for the Node's current pairing after the ask.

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

/**
 * The refresh over the Hub's database, by a Hub at `version`. It reads the Agent's address and the
 * Hub credential together, then ends that read before the call, since the Hub records the
 * publication while the call waits. It answers `refreshed` only with a publication recorded for
 * the same pairing, newer than the one held before the call and at least as new as the sequence
 * the Agent named.
 */
export function inventoryRefresher(
  database: Database,
  version: string,
): (node: NodeIdentity) => Promise<InventoryRefreshAnswer> {
  const credentials = hubCredentials(database);
  return async (node) => {
    const { credential, origin, previous } = database
      .transaction(() => ({
        credential: credentials.get(node),
        origin: nodeCredentials(database).node(node)?.agentOrigin,
        previous: readInventory(database, node)?.sequence ?? 0,
      }))
      .deferred();
    if (!credential) {
      return unavailable(`Pair ${node} before requesting an inventory.`);
    }
    if (!origin) {
      return unavailable(
        `The Hub has no address for the Agent of ${node}. Pair it with --agent-url to request a refresh.`,
      );
    }

    let response: Response;
    try {
      response = await fetch(new URL(inventoryPath, origin), {
        headers: {
          [authorizationHeaderName]: authorizationHeader(credential),
          [versionHeader]: formatParty({ program: 'hub', version }),
        },
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(inventoryRefreshTimeoutMs),
      });
    } catch {
      return unavailable(`The Agent of ${node} did not answer. Check its address and try again.`);
    }
    void response.body?.cancel();
    if (response.status !== 204) {
      return unavailable(
        `The Agent of ${node} could not refresh its inventory (HTTP ${response.status}). Check the Agent and Hub services.`,
      );
    }

    const sequence = Number(response.headers.get(inventorySequenceHeader));
    const current = database
      .transaction(() =>
        credentials.get(node) === credential ? readInventory(database, node) : undefined,
      )
      .deferred();
    if (
      !current ||
      current.failedAt !== undefined ||
      !Number.isSafeInteger(sequence) ||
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
