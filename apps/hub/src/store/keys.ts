import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { linkSync, rmSync } from 'node:fs';

import {
  EX_CANTCREAT,
  EX_CONFIG,
  EX_NOINPUT,
  FatalError,
  escapeControlCharacters,
} from '@loomcli/core';

import { readKeyFile, storeKeyPath, writeKeyFile } from './key-file.js';
import { flushPlatform } from './platform.js';
import { newStoreKey, openEntry, sealEntry } from './seal.js';
import {
  checkStoreLocked,
  nextKeyPath,
  readState,
  settleLeftoverKey,
  StoreKeyMismatchError,
  StoreKeyMissingError,
  underWriteLock,
  writeState,
} from './state.js';
import { holdKey } from './store.js';

// What the `store` commands do to the store key (ADR-0052): export it as the recovery key, put a
// recovery key back, rotate it, and reset the store. Each holds the database's write lock while it
// reads or writes the key file. None prints the key or takes it as an argument.

/** `store export-key` was given a file that exists. A recovery key never replaces a file. */
export class RecoveryKeyExistsError extends FatalError {
  static override readonly code = 'recovery-key-exists';
  static override readonly exitCode = EX_CANTCREAT;

  constructor(path: string) {
    super(
      `${escapeControlCharacters(path)} already exists, and a recovery key never replaces a file. Name a file that does not exist.`,
    );
    this.name = 'RecoveryKeyExistsError';
  }
}

/** `store export-key` could not write the recovery key where it was told to. */
export class RecoveryKeyUnwrittenError extends FatalError {
  static override readonly code = 'recovery-key-unwritten';
  static override readonly exitCode = EX_CANTCREAT;

  constructor(path: string, why: string) {
    super(
      `The recovery key could not be written to ${escapeControlCharacters(path)} (${why}). Check that its folder exists and that the Hub's account can write there. A volume formatted as FAT or exFAT cannot take the file directly: export to a folder on the Hub's own disk, then copy the file to that volume and delete the first copy.`,
    );
    this.name = 'RecoveryKeyUnwrittenError';
  }
}

/** A command that puts a key in place found a store key file already there. */
export class StoreKeyInPlaceError extends FatalError {
  static override readonly code = 'store-key-in-place';
  static override readonly exitCode = EX_CONFIG;

  constructor(databasePath: string, command: 'restore-key' | 'reset') {
    super(
      `The store key file ${escapeControlCharacters(storeKeyPath(databasePath))} is in place, and store ${command} never replaces it. ${
        command === 'reset'
          ? 'Resetting deletes every entry of the store, so move that file away first if the store must be reset.'
          : 'Move that file away first if it is not the key of this database.'
      }`,
    );
    this.name = 'StoreKeyInPlaceError';
  }
}

/** `store restore-key` was given a file that is not the key the database records. */
export class RecoveryKeyMismatchError extends FatalError {
  static override readonly code = 'recovery-key-mismatch';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string) {
    super(
      `${escapeControlCharacters(path)} is not the key this database's store was encrypted under: it is another store's key, or one from before a rotation. Find the recovery key exported after the last rotation, or reset the store with handspike-hub store reset.`,
    );
    this.name = 'RecoveryKeyMismatchError';
  }
}

/** `store restore-key` was given a file that is not there. */
export class NoRecoveryKeyError extends FatalError {
  static override readonly code = 'no-recovery-key';
  static override readonly exitCode = EX_NOINPUT;

  constructor(path: string) {
    super(`No recovery key at ${escapeControlCharacters(path)}.`);
    this.name = 'NoRecoveryKeyError';
  }
}

/** A command that works on the store key found a database that records none. */
export class NoStoreKeyRecordedError extends FatalError {
  static override readonly code = 'no-store-key-recorded';
  static override readonly exitCode = EX_CONFIG;

  constructor(databasePath: string) {
    super(
      `The database at ${escapeControlCharacters(databasePath)} records no store key, so it has no store to work on. Start the Hub once to make one, or run handspike-hub store confirm-restore when it is held.`,
    );
    this.name = 'NoStoreKeyRecordedError';
  }
}

// The key file's key, when it is the one the database records. The caller holds the write lock.
function recordedKey(database: Database) {
  settleLeftoverKey(database);
  const path = database.filename;
  const state = readState(database);
  if (state === undefined) {
    throw new NoStoreKeyRecordedError(path);
  }
  const key = readKeyFile(storeKeyPath(path));
  if (key === undefined) {
    throw new StoreKeyMissingError(path);
  }
  if (key.id !== state.keyId) {
    throw new StoreKeyMismatchError(path);
  }
  return key;
}

/**
 * Writes the store key of `database` to `to` as a recovery key, with mode 0600. Throws
 * `RecoveryKeyExistsError` when `to` exists, and never replaces it.
 */
export function exportKey(database: Database, to: string): void {
  underWriteLock(database, () => {
    const key = recordedKey(database);
    // Written whole beside the target first, then linked to its name, which fails when the name
    // is taken. So the recovery key is never half written and never replaces a file.
    const whole = `${to}.partial-${randomBytes(8).toString('hex')}`;
    try {
      writeKeyFile(whole, key, flushPlatform, key.rest);
      linkSync(whole, to);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : '';
      if (code === 'EEXIST') {
        throw new RecoveryKeyExistsError(to);
      }
      // The volume has no hard links (ENOTSUP on exFAT, EPERM on vfat), cannot be written, or the
      // folder is not there. None is a defect of the Hub: say what to do instead.
      if (code !== '') {
        throw new RecoveryKeyUnwrittenError(to, code);
      }
      throw error;
    } finally {
      rmSync(whole, { force: true });
    }
  });
}

/**
 * Puts the recovery key at `from` in place as the store key file of `database`. Throws
 * `StoreKeyInPlaceError` when a key file is there, `NoRecoveryKeyError` when `from` is not, and
 * `RecoveryKeyMismatchError` when it is not the key the database records.
 */
export function restoreKey(database: Database, from: string): void {
  underWriteLock(database, () => {
    settleLeftoverKey(database);
    const path = database.filename;
    if (readKeyFile(storeKeyPath(path)) !== undefined) {
      throw new StoreKeyInPlaceError(path, 'restore-key');
    }
    const recovery = readKeyFile(from, 'recovery-key');
    if (recovery === undefined) {
      throw new NoRecoveryKeyError(from);
    }
    if (readState(database)?.keyId !== recovery.id) {
      throw new RecoveryKeyMismatchError(from);
    }
    writeKeyFile(storeKeyPath(path), recovery, flushPlatform, recovery.rest);
  });
}

type EntryRow = { name: string; nonce: Uint8Array; sealed: Uint8Array };

/**
 * Makes a new store key and encrypts every entry again under it, in one transaction, so the
 * entries never use two keys. The new key is written beside the old one before the transaction
 * and takes its place after it commits; a rotation that stops between the two is settled by the
 * next command that opens the database. Throws, changing nothing, on a store that does not open:
 * in the restore hold, or with a key file that is missing or another store's.
 */
export function rotateKey(database: Database): void {
  const path = database.filename;
  const next = newStoreKey();
  underWriteLock(database, () => {
    const current = checkStoreLocked(database);
    const state = readState(database);
    if (state === undefined) {
      throw new NoStoreKeyRecordedError(path);
    }
    writeKeyFile(nextKeyPath(path), next, flushPlatform);
    const entries = database
      .query<EntryRow, []>('SELECT name, nonce, sealed FROM store_entry')
      .all();
    const replace = database.query(
      'UPDATE store_entry SET key_id = ?, nonce = ?, sealed = ? WHERE name = ?',
    );
    for (const entry of entries) {
      const sealed = sealEntry(next, entry.name, openEntry(current, entry.name, entry));
      replace.run(next.id, sealed.nonce, sealed.sealed, entry.name);
    }
    writeState(database, { ...state, keyId: next.id });
  });
  underWriteLock(database, () => {
    settleLeftoverKey(database);
  });
  holdKey(database, next);
}

/**
 * Deletes every entry of the store and makes a new key, for a Hub whose key is lost. Throws
 * `StoreKeyInPlaceError` while a key file is in place. The trust count and the hashes of the Agent
 * and CLI credentials stay, so each paired Node is then one the Hub must pair again.
 */
export function resetStore(database: Database): void {
  underWriteLock(database, () => {
    settleLeftoverKey(database);
    const path = database.filename;
    if (readKeyFile(storeKeyPath(path)) !== undefined) {
      throw new StoreKeyInPlaceError(path, 'reset');
    }
    const state = readState(database);
    if (state === undefined) {
      throw new NoStoreKeyRecordedError(path);
    }
    database.run('DELETE FROM store_entry');
    const key = newStoreKey();
    writeKeyFile(storeKeyPath(path), key, flushPlatform);
    writeState(database, { ...state, keyId: key.id });
  });
}
