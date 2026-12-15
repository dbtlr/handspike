import type { Database } from 'bun:sqlite';

import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { Publication } from '@handspike/api/inventory.js';
import { factNameSchema, inventorySchema } from '@handspike/engine/inventory/schema.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { z } from 'zod';

const historySchema = z.record(
  factNameSchema,
  z.strictObject({
    collectedAt: z.iso.datetime({ precision: 3 }),
    status: z.enum(['yes', 'no']),
  }),
);
type LastKnown = z.infer<typeof historySchema>;

export type StoredInventory = {
  readonly sequence: number;
  readonly inventory: Inventory;
  /** When set the latest inspection failed and all the retained observations are historical. */
  readonly failedAt?: string | undefined;
  readonly receivedAt: string;
  /** Only for reference. Plans read the current facts in inventory. */
  readonly lastKnown: LastKnown;
};

/** A stored inventory as JSON carries it, such as from the serving Hub to `node inventory`. */
export const storedInventorySchema = z.object({
  failedAt: z.string().optional(),
  inventory: inventorySchema,
  lastKnown: historySchema,
  receivedAt: z.string(),
  sequence: z.number(),
});

type Row = {
  inventory: string | null;
  failed_at: string | null;
  last_known: string;
  sequence: number;
  received_at: string | null;
};

function stored(row: Row | null): StoredInventory | undefined {
  if (!row || row.inventory === null || row.received_at === null) {
    return undefined;
  }
  return {
    ...(row.failed_at === null ? {} : { failedAt: row.failed_at }),
    inventory: inventorySchema.parse(JSON.parse(row.inventory)),
    lastKnown: historySchema.parse(JSON.parse(row.last_known)),
    receivedAt: row.received_at,
    sequence: row.sequence,
  };
}

/** Distinguish a first failed inspection from a pairing that has never reported. */
export function inventoryStatus(
  database: Database,
  node: NodeIdentity,
): StoredInventory | { failedAt: string } | undefined {
  const row = database
    .query<Row, [string]>(`
    SELECT i.* FROM node_inventory i JOIN credential c ON c.hash = i.agent
    WHERE c.node = ? AND c.kind = 'agent'`)
    .get(node);
  if (row?.inventory === null && row.failed_at !== null) {
    return { failedAt: row.failed_at };
  }
  return stored(row);
}

export function readInventory(database: Database, node: NodeIdentity): StoredInventory | undefined {
  const result = inventoryStatus(database, node);
  return result && 'inventory' in result ? result : undefined;
}

// Keep only the last successful answer for each check still in scope and now inconclusive.
function history(current: Inventory, previous: StoredInventory): LastKnown {
  const known: LastKnown = {};
  for (const [name, fact] of Object.entries(current.facts)) {
    if (fact.status === 'unknown') {
      const prior = previous.inventory.facts[name];
      const last =
        prior && prior.status !== 'unknown'
          ? { collectedAt: previous.inventory.collectedAt, status: prior.status }
          : previous.lastKnown[name];
      if (last) {
        known[name] = last;
      }
    }
  }
  return known;
}

export type RecordInventory = (
  agent: CredentialHash,
  publication: Publication,
) => { outcome: 'recorded' } | { outcome: 'stale'; sequence: number } | { outcome: 'unpaired' };

/** Recheck the Agent credential at commit time, since a pairing can change during upload. */
export function inventoryRecorder(database: Database, now: () => string): RecordInventory {
  const paired = database.query("SELECT 1 FROM credential WHERE kind = 'agent' AND hash = ?");
  const latest = database.query<Row, [string]>('SELECT * FROM node_inventory WHERE agent = ?');
  const fail = database.query(`
    INSERT INTO node_inventory (agent, sequence, failed_at, last_known) VALUES (?, ?, ?, '{}')
    ON CONFLICT (agent) DO UPDATE SET sequence = excluded.sequence, failed_at = excluded.failed_at`);
  const replace = database.query(`
    INSERT OR REPLACE INTO node_inventory (agent, sequence, received_at, inventory, last_known)
    VALUES (?, ?, ?, ?, ?)`);
  const record: RecordInventory = (agent, { inventory, sequence }) => {
    if (!paired.get(agent)) {
      return { outcome: 'unpaired' };
    }
    const prior = latest.get(agent);
    if (prior && prior.sequence >= sequence) {
      return { outcome: 'stale', sequence: prior.sequence };
    }
    if (inventory === null) {
      fail.run(agent, sequence, now());
      return { outcome: 'recorded' };
    }
    const previous = stored(prior);
    const lastKnown = previous ? history(inventory, previous) : {};
    replace.run(agent, sequence, now(), JSON.stringify(inventory), JSON.stringify(lastKnown));
    return { outcome: 'recorded' };
  };
  return database.transaction(record).immediate;
}
