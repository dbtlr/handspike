import type { Database } from 'bun:sqlite';

import { readKeyFile, storeKeyPath } from './key-file.js';
import { openEntry, sealEntry } from './seal.js';
import type { StoreKey } from './seal.js';
import {
  nextKeyPath,
  raiseTrustCount,
  readState,
  RestoreHoldError,
  StoreKeyMismatchError,
  StoreKeyMissingError,
} from './state.js';

// The entries of the Hub's store (ADR-0052): the one reader and writer of each secret the Hub
// keeps. A value leaves this module only as the return of `get`, and is in the database only as
// ciphertext.

/** The name of the entry that holds the Hub credential of `node`. */
export const hubCredentialEntry = (node: string): string => `hub-credential/${node}`;

/** The name of the entry that holds the Hub's trust anchor. */
export const trustAnchorEntry = 'tls-anchor';

export type HubStore = {
  /** The entry's value, or `undefined` when the store holds none of that name. */
  get: (name: string) => string | undefined;
  /** Keeps `value` as the entry `name`, replacing any, sealed with a nonce of its own. */
  put: (name: string, value: string) => void;
  /** Deletes the entry `name`. */
  remove: (name: string) => void;
  /** Raises the trust count for a pairing or a revocation, inside its transaction. */
  raiseTrustCount: () => void;
};

type EntryRow = { key_id: string; nonce: Uint8Array; sealed: Uint8Array };

// The key each open database last read from its key file, so an entry is not a file read.
const heldKeys = new WeakMap<Database, StoreKey>();

/** Keeps `key` as the store key `database` reads its entries with. */
export function holdKey(database: Database, key: StoreKey): void {
  heldKeys.set(database, key);
}

// The key whose identity is `keyId`: the one held, or the one in the key file, or in the file a
// rotation that has committed wrote beside it. This only reads: a leftover file is settled by the
// next open, which holds the write lock.
function keyOf(database: Database, keyId: string): StoreKey {
  const held = heldKeys.get(database);
  if (held?.id === keyId) {
    return held;
  }
  const path = database.filename;
  const current = readKeyFile(storeKeyPath(path));
  const found = current?.id === keyId ? current : readKeyFile(nextKeyPath(path));
  if (found?.id !== keyId) {
    throw current === undefined ? new StoreKeyMissingError(path) : new StoreKeyMismatchError(path);
  }
  heldKeys.set(database, found);
  return found;
}

/** The store of an open Hub database. */
export function hubStore(database: Database): HubStore {
  const find = database.query<EntryRow, [string]>(
    'SELECT key_id, nonce, sealed FROM store_entry WHERE name = ?',
  );
  const upsert = database.query(
    `INSERT INTO store_entry (name, key_id, nonce, sealed) VALUES (?, ?, ?, ?)
     ON CONFLICT (name) DO UPDATE
       SET key_id = excluded.key_id, nonce = excluded.nonce, sealed = excluded.sealed`,
  );
  const remove = database.query('DELETE FROM store_entry WHERE name = ?');
  return {
    get: (name) => {
      const row = find.get(name);
      return row === null
        ? undefined
        : openEntry(keyOf(database, row.key_id), name, { nonce: row.nonce, sealed: row.sealed });
    },
    put: (name, value) => {
      const state = readState(database);
      if (state === undefined) {
        throw new RestoreHoldError(database.filename, 'no-key-recorded');
      }
      const key = keyOf(database, state.keyId);
      const sealed = sealEntry(key, name, value);
      upsert.run(name, key.id, sealed.nonce, sealed.sealed);
    },
    raiseTrustCount: () => {
      raiseTrustCount(database);
    },
    remove: (name) => {
      remove.run(name);
    },
  };
}
