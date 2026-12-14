import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { nodeInventoryCommand } from '../commands/node-inventory.js';
import { inventoryStatus } from '../database/inventory.js';
import type { StoredInventory } from '../database/inventory.js';
import { openExistingDatabase } from '../database/open.js';
import { localHub } from '../local/client.js';
import { databasePathFrom } from './serve.js';

// `handspike-hub node inventory`: the latest inventory of a Node from the database, or, with
// `--refresh`, the one the Hub serving the database records once it has asked the Agent to inspect
// now (ADR-0049, ADR-0054).

class InventoryUnavailableError extends FatalError {
  static override readonly code = 'inventory-unavailable';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'InventoryUnavailableError';
  }
}

// Has the serving Hub refresh the Node's inventory, and answers the inventory it recorded.
async function refresh(
  databasePath: string,
  node: NodeIdentity,
  signal: AbortSignal,
): Promise<StoredInventory> {
  const answer = await localHub(databasePath, Package.version).inventory(node, signal);
  if (answer.outcome === 'unavailable') {
    throw new InventoryUnavailableError(answer.detail);
  }
  return answer.inventory;
}

export const showInventory: ActionHandler<typeof nodeInventoryCommand> = async ({
  args,
  host,
  options,
  out,
  signal,
}) => {
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const stored = options.refresh
      ? await refresh(databasePath, args.node, signal)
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
