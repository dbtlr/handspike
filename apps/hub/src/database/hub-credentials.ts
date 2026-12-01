import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

// The Hub's own credential for each Agent (ADR-0042). The Hub presents it to call the Agent, so it
// keeps it whole, not as a hash. This module is the one interface every read and write of it goes
// through: moving it into the encrypted store of ADR-0009 (HSPK-68) changes only this module. Until
// then it sits in the Hub's database, in plain form, in the `hub_credential` table, so the database
// and its backups hold every Node's Hub credential, as ADR-0042's consequences say.

/** The Hub credential of each paired Node. */
export type HubCredentials = {
  /** Keeps `credential` as the Node's Hub credential, replacing any it held. */
  put: (node: NodeIdentity, credential: string, issuedAt: string) => void;
  /** The Node's Hub credential, or `undefined` when the Node is not paired. */
  get: (node: NodeIdentity) => string | undefined;
  /** Deletes the Node's Hub credential, so the Hub can no longer call its Agent. */
  remove: (node: NodeIdentity) => void;
};

export function hubCredentials(database: Database): HubCredentials {
  const upsert = database.query(
    `INSERT INTO hub_credential (node, credential, issued_at) VALUES (?, ?, ?)
     ON CONFLICT (node) DO UPDATE SET credential = excluded.credential, issued_at = excluded.issued_at`,
  );
  const find = database.query<{ credential: string }, [string]>(
    'SELECT credential FROM hub_credential WHERE node = ?',
  );
  const remove = database.query('DELETE FROM hub_credential WHERE node = ?');
  return {
    get: (node) => find.get(node)?.credential,
    put: (node, credential, issuedAt) => {
      assertInstant('issuedAt', issuedAt);
      upsert.run(node, credential, issuedAt);
    },
    remove: (node) => {
      remove.run(node);
    },
  };
}
