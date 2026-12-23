import type { Database } from 'bun:sqlite';

import { credentialHashSchema } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import type { NodeIdentity } from '@handspike/api/identity.js';

/** Whether `node` is a Node of this Hub, and not a machine that is still to be paired. */
export const isPaired = (database: Database, node: NodeIdentity): boolean =>
  database.query('SELECT 1 FROM node WHERE identity = ? AND revoked_at IS NULL').get(node) !== null;

/**
 * What names the pairing `node` has now, the hash of its Agent's credential, or `undefined` while it
 * has none. Each pairing has a credential of its own, so work planned under one is told from the next.
 */
export function pairingOf(database: Database, node: string): CredentialHash | undefined {
  const row = database
    .query<{ hash: string }, [string]>(
      "SELECT hash FROM credential WHERE node = ? AND kind = 'agent'",
    )
    .get(node);
  return row === null ? undefined : credentialHashSchema.parse(row.hash);
}
