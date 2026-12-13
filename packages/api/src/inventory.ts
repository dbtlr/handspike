import { inventorySchema } from '@handspike/engine/inventory/schema.js';
import { z } from 'zod';

/** The Agent numbers inspections before collecting them, across restarts (ADR-0049). */
export const publicationSchema = z.strictObject({
  /** Null marks a failed inspection. It supersedes the old facts without redating the inventory. */
  inventory: inventorySchema.nullable(),
  sequence: z.int().positive(),
});
export type Publication = z.infer<typeof publicationSchema>;

/** On a conflict the Agent advances past this number and inspects again. */
export const inventorySequenceHeader = 'Handspike-Inventory-Sequence';

/** A requested inspection can follow one already running. Each gets 50 s including one retry. */
export const inventoryRefreshTimeoutMs = 105_000;
