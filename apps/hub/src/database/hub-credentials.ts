import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';

import { hubCredentialEntry, hubStore } from '../store/store.js';

// The Hub's own credential for each Agent (ADR-0053). The Hub presents it to call the Agent, so it
// keeps it whole, not as a hash, as an entry of its encrypted store (ADR-0052). This module is the
// one interface every read and write of it goes through. The database and its backups hold it only
// as ciphertext.

/** The Hub credential of each paired Node. */
export type HubCredentials = {
  /** Keeps `credential` as the Node's Hub credential, replacing any it held. */
  put: (node: NodeIdentity, credential: string) => void;
  /**
   * The Node's Hub credential, or `undefined` when the Hub holds none: the Node is not paired, or
   * it was paired before the store existed and must be paired again.
   */
  get: (node: NodeIdentity) => string | undefined;
  /** Deletes the Node's Hub credential, so the Hub can no longer call its Agent. */
  remove: (node: NodeIdentity) => void;
};

export function hubCredentials(database: Database): HubCredentials {
  const store = hubStore(database);
  return {
    get: (node) => store.get(hubCredentialEntry(node)),
    put: (node, credential) => {
      store.put(hubCredentialEntry(node), credential);
    },
    remove: (node) => {
      store.remove(hubCredentialEntry(node));
    },
  };
}
