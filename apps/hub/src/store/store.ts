import type { Database } from 'bun:sqlite';

import { readKeyFile, storeKeyPath } from './key-file.js';
import { openEntry, sealEntry } from './seal.js';
import type { StoreKey } from './seal.js';
import {
  nextKeyPath,
  readState,
  RestoreHoldError,
  StoreKeyMismatchError,
  StoreKeyMissingError,
  underWriteLock,
} from './state.js';

// The entries of the Hub's store: the one reader and writer of each secret the Hub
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
// next open, which holds the write lock. The file beside it is read first: a rotation then renames
// it over the key file, and in the other order that rename between the two reads would hide the key.
function keyOf(database: Database, keyId: string): StoreKey {
  const held = heldKeys.get(database);
  if (held?.id === keyId) {
    return held;
  }
  const path = database.filename;
  const next = readKeyFile(nextKeyPath(path));
  const found = next?.id === keyId ? next : readKeyFile(storeKeyPath(path));
  if (found?.id !== keyId) {
    throw found === undefined ? new StoreKeyMissingError(path) : new StoreKeyMismatchError(path);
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
  const read = (name: string): string | undefined => {
    const row = find.get(name);
    return row === null
      ? undefined
      : openEntry(keyOf(database, row.key_id), name, { nonce: row.nonce, sealed: row.sealed });
  };
  return {
    get: (name) => {
      try {
        return read(name);
      } catch (error) {
        const keyNotFound =
          error instanceof StoreKeyMissingError || error instanceof StoreKeyMismatchError;
        // A transaction keeps the row it first saw, so a second look inside one finds the same. Such
        // a read still fails when a whole rotation ends after the transaction's first read.
        if (!keyNotFound || database.inTransaction) {
          throw error;
        }
        // A whole rotation may have passed since the row was read: look once more, holding the lock so
        // that no other can pass. A read-only connection takes no lock and only reads again.
        return underWriteLock(database, () => read(name));
      }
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
    remove: (name) => {
      remove.run(name);
    },
  };
}
