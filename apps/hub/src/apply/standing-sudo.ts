import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { jobState } from '@handspike/engine/jobs/schema.js';
import { packageObservation } from '@handspike/engine/packages/schema.js';
import { z } from 'zod';

import { readInventory } from '../database/inventory.js';
import { discoveredNeeds } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';

// What the Hub knows of a Node's full passwordless sudo: when to ask the Agent for it, beyond what
// the Fleet configuration declares, and what the Agent last answered.

/** Whether the Agent's current inventory says the Node has full passwordless sudo. */
export function hasFullPasswordlessSudo(database: Database, node: NodeIdentity): boolean {
  const stored = readInventory(database, node);
  return (
    stored !== undefined && !stored.failedAt && stored.inventory.fullPasswordlessSudo === 'allowed'
  );
}

const captured = <T extends z.ZodType>(data: T) =>
  z.object({ data, status: z.literal('captured') });
const installedJobs = captured(jobState);
const packages = captured(packageObservation);

/**
 * Whether the Node has work that needs root which its configuration need not declare: an installed
 * system schedule, whose removal needs root, or a need for sudo found by an earlier run.
 */
export function hasOpenRootWork(database: Database, node: NodeIdentity): boolean {
  const state = nodeStateStore(database).get(node)?.state;
  return (
    installedJobs.safeParse(state?.jobs).data?.data.rows.some((row) => row.system) === true ||
    (packages.safeParse(state?.packages).data?.data.needsSudo ?? []).length > 0 ||
    discoveredNeeds(database, node).size > 0
  );
}
