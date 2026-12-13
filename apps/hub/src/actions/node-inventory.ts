import type { Database } from 'bun:sqlite';

import { authorizationHeader, authorizationHeaderName } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { inventoryRefreshTimeoutMs, inventorySequenceHeader } from '@handspike/api/inventory.js';
import { inventoryPath } from '@handspike/api/paths.js';
import { formatParty, versionHeader } from '@handspike/api/version.js';
import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { nodeInventoryCommand } from '../commands/node-inventory.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { inventoryStatus, readInventory } from '../database/inventory.js';
import type { StoredInventory } from '../database/inventory.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom } from './serve.js';

class InventoryUnavailableError extends FatalError {
  static override readonly code = 'inventory-unavailable';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'InventoryUnavailableError';
  }
}

// Read the address and credential together. The Hub service records the publication while
// this command waits, so the read transaction must end before the call.
async function refresh(
  database: Database,
  node: NodeIdentity,
  signal: AbortSignal,
): Promise<StoredInventory> {
  const credentials = hubCredentials(database);
  const { credential, origin, previous } = database
    .transaction(() => ({
      credential: credentials.get(node),
      origin: nodeCredentials(database).node(node)?.agentOrigin,
      previous: readInventory(database, node)?.sequence ?? 0,
    }))
    .deferred();
  if (!credential) {
    throw new InventoryUnavailableError(`Pair ${node} before requesting an inventory.`);
  }
  if (!origin) {
    throw new InventoryUnavailableError(
      `The Hub has no address for the Agent of ${node}. Pair it with --agent-url to request a refresh.`,
    );
  }

  let response: Response;
  try {
    response = await fetch(new URL(inventoryPath, origin), {
      headers: {
        [authorizationHeaderName]: authorizationHeader(credential),
        [versionHeader]: formatParty({ program: 'hub', version: Package.version }),
      },
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(inventoryRefreshTimeoutMs)]),
    });
  } catch {
    throw new InventoryUnavailableError(
      `The Agent of ${node} did not answer. Check its address and try again.`,
    );
  }
  void response.body?.cancel();
  if (response.status !== 204) {
    throw new InventoryUnavailableError(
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
    throw new InventoryUnavailableError(
      `The Hub did not record a fresh inventory for the current pairing of ${node}. Check the Hub service and try again.`,
    );
  }
  return current;
}

export const showInventory: ActionHandler<typeof nodeInventoryCommand> = async ({
  args,
  host,
  options,
  out,
  signal,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const stored = options.refresh
      ? await refresh(database, args.node, signal)
      : inventoryStatus(database, args.node);
    if (!stored) {
      throw new InventoryUnavailableError(
        `The Hub has no inventory for ${args.node}. Wait for a check-in or try --refresh.`,
      );
    }
    if (!('inventory' in stored)) {
      throw new InventoryUnavailableError(
        `The latest inspection failed for ${args.node} at ${stored.failedAt}. No earlier inventory is available. Try --refresh.`,
      );
    }
    await out.results(stored);
  } finally {
    database.close();
  }
};
