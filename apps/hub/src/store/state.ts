import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { existsSync, renameSync, rmSync } from 'node:fs';

import { EX_CONFIG, FatalError, escapeControlCharacters } from '@loomcli/core';

import { readKeyFile, storeKeyPath, writeKeyFile } from './key-file.js';
import { flushPlatform } from './platform.js';
import { newStoreKey } from './seal.js';
import type { StoreKey } from './seal.js';
import { readTrustFile, trustFilePath, writeTrustFile } from './trust-file.js';
import type { TrustMark } from './trust-file.js';

// What the Hub's database and the two files beside it say about the store, and the
// checks every open makes: the store key file must hold the key the database records, and the
// trust file must hold the database's trust count in its lineage. A difference in the first stops
// the Hub; a difference in the second is the restore hold.
//
// Every change to either file is made while holding the database's write lock, and a leftover file
// is removed only under it, so one Hub process never acts on a file another is part way through
// writing. A check that finds a difference without the lock makes it again with the lock before
// it believes it.
//
// The Hub raises the trust count twice for each pairing, revocation, approved access route or work
// for a Node. The first raise commits the database's count, then writes the file, and only then is
// anything recorded, so once a record can exist, every copy made before the raise is below the file.
// The record's own transaction raises the count again, so a copy made between the two is below it as
// well, and the file is brought up to that before the caller acts on the record. Each raise brings
// the file up first, so a Hub that dies at any point leaves its database at most one ahead. The next
// open brings the file up. The file is never ahead of the database it belongs to.

/** What the database records about its store: its key, and its trust count in its lineage. */
export type StoreState = TrustMark & { readonly keyId: string };

/** Where a rotation writes the new key before its transaction commits. */
export const nextKeyPath = (databasePath: string): string => `${storeKeyPath(databasePath)}.next`;

/** Why a Hub is in the restore hold, as a clause that follows "because". */
export type HoldReason =
  | 'database-behind'
  | 'trust-file-older'
  | 'other-lineage'
  | 'no-trust-file'
  | 'trust-file-unreadable'
  | 'no-key-recorded';

const holdSentences: Readonly<Record<HoldReason, string>> = {
  'database-behind':
    "the database is from before a pairing, a revocation, an approved SSH route or work this Hub recorded since: its trust count is below the trust file's",
  'no-key-recorded':
    'the database records no store key, and a store key file or a trust file is already beside it',
  'no-trust-file': 'the database records a trust count and no trust file is beside it',
  'other-lineage':
    "the database is from before a confirmed restore, or belongs to another Hub: its lineage is not the trust file's",
  'trust-file-older':
    "the trust file is older than the database: its trust count is more than one below the database's",
  'trust-file-unreadable': 'the trust file beside the database cannot be read',
};

/**
 * The Hub is in the restore hold: its database and its trust file disagree, so the
 * database may have been restored from before a pairing, a revocation, an approved access route or
 * work for a Node.
 */
export class RestoreHoldError extends FatalError {
  static override readonly code = 'restore-hold';
  static override readonly exitCode = EX_CONFIG;
  readonly reason: HoldReason;

  constructor(databasePath: string, reason: HoldReason) {
    super(
      `The Hub is in the restore hold because ${holdSentences[reason]}. It accepts no credential and starts no work. Run handspike-hub store confirm-restore to see which Nodes the database at ${escapeControlCharacters(databasePath)} trusts and end the hold.`,
    );
    this.name = 'RestoreHoldError';
    this.reason = reason;
  }
}

/** The database records a store key, and no store key file is beside it. */
export class StoreKeyMissingError extends FatalError {
  static override readonly code = 'store-key-missing';
  static override readonly exitCode = EX_CONFIG;

  constructor(databasePath: string) {
    super(
      `The Hub's store key file ${escapeControlCharacters(storeKeyPath(databasePath))} is missing, so the store cannot be opened. Restore the recovery key with handspike-hub store restore-key, or reset the store with handspike-hub store reset, after which every Node is paired again.`,
    );
    this.name = 'StoreKeyMissingError';
  }
}

/** The store key file beside the database holds a key other than the one the database records. */
export class StoreKeyMismatchError extends FatalError {
  static override readonly code = 'store-key-mismatch';
  static override readonly exitCode = EX_CONFIG;

  constructor(databasePath: string) {
    super(
      `The store key file ${escapeControlCharacters(storeKeyPath(databasePath))} holds another store's key, not the one this database records. Move that file away, then restore the recovery key with handspike-hub store restore-key, or reset the store with handspike-hub store reset.`,
    );
    this.name = 'StoreKeyMismatchError';
  }
}

type StateRow = { key_id: string; lineage: string; trust_count: number };

/** The store's row of the database, or `undefined` before the Hub has made or adopted a key. */
export function readState(database: Database): StoreState | undefined {
  const row = database
    .query<StateRow, []>('SELECT key_id, lineage, trust_count FROM store_state WHERE id = 1')
    .get();
  return row === null
    ? undefined
    : { count: row.trust_count, keyId: row.key_id, lineage: row.lineage };
}

/** Records `state` as the store's row, replacing any. */
export function writeState(database: Database, state: StoreState): void {
  database.run(
    `INSERT INTO store_state (id, key_id, lineage, trust_count) VALUES (1, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET key_id = excluded.key_id, lineage = excluded.lineage,
       trust_count = excluded.trust_count`,
    [state.keyId, state.lineage, state.count],
  );
}

/** A new lineage for a trust count. */
export const newLineage = (): string => randomBytes(16).toString('base64url');

// What a look at the database and its files found, in the order the checks are made.
type Finding =
  | { readonly kind: 'ready'; readonly key: StoreKey }
  | { readonly kind: 'new' }
  | { readonly kind: 'leftover' }
  | { readonly kind: 'file-behind' }
  | { readonly kind: 'key-missing' }
  | { readonly kind: 'key-mismatch' }
  | { readonly kind: 'held'; readonly reason: HoldReason };

// `file-behind` is a raise that stopped before it wrote the file, which is no reason for a hold.
function trustFinding(state: StoreState, path: string): HoldReason | 'file-behind' | undefined {
  const file = readTrustFile(trustFilePath(path));
  if (file.kind === 'missing') {
    return 'no-trust-file';
  }
  if (file.kind === 'unreadable') {
    return 'trust-file-unreadable';
  }
  if (file.lineage !== state.lineage) {
    return 'other-lineage';
  }
  if (state.count < file.count) {
    return 'database-behind';
  }
  if (state.count === file.count) {
    return undefined;
  }
  return state.count === file.count + 1 ? 'file-behind' : 'trust-file-older';
}

function look(database: Database): Finding {
  const path = database.filename;
  if (existsSync(nextKeyPath(path))) {
    return { kind: 'leftover' };
  }
  const state = readState(database);
  const key = readKeyFile(storeKeyPath(path));
  if (state === undefined) {
    return key === undefined && readTrustFile(trustFilePath(path)).kind === 'missing'
      ? { kind: 'new' }
      : { kind: 'held', reason: 'no-key-recorded' };
  }
  if (key === undefined) {
    return { kind: 'key-missing' };
  }
  if (key.id !== state.keyId) {
    return { kind: 'key-mismatch' };
  }
  const found = trustFinding(state, path);
  if (found === undefined) {
    return { key, kind: 'ready' };
  }
  return found === 'file-behind' ? { kind: found } : { kind: 'held', reason: found };
}

/**
 * Ends a rotation that stopped part way: of the key file and the one a rotation wrote beside it,
 * keeps the one whose identity the database records and deletes the other. The caller holds the
 * database's write lock, so no rotation is part way through.
 */
export function settleLeftoverKey(database: Database): void {
  const path = database.filename;
  const next = readKeyFile(nextKeyPath(path));
  if (next === undefined) {
    return;
  }
  if (readState(database)?.keyId === next.id) {
    renameSync(nextKeyPath(path), storeKeyPath(path));
  } else {
    rmSync(nextKeyPath(path), { force: true });
  }
}

/** Runs `work` holding the database's write lock, in one transaction. */
export function underWriteLock<T>(database: Database, work: () => T): T {
  return database.transaction(work).immediate();
}

// Makes the key and the trust file of a database that records none and has neither beside it.
function makeStore(database: Database): StoreKey {
  const path = database.filename;
  const key = newStoreKey();
  const mark = { count: 0, lineage: newLineage() };
  writeKeyFile(storeKeyPath(path), key, flushPlatform);
  writeTrustFile(trustFilePath(path), mark, flushPlatform);
  writeState(database, { ...mark, keyId: key.id });
  return key;
}

function settled(database: Database): Finding {
  settleLeftoverKey(database);
  const found = look(database);
  if (found.kind === 'file-behind') {
    writeCount(database);
    return look(database);
  }
  return found.kind === 'new' ? { key: makeStore(database), kind: 'ready' } : found;
}

// The key a finding allows the store to be opened with, or the error that says why it cannot.
function keyOrThrow(found: Finding, path: string): StoreKey {
  switch (found.kind) {
    case 'ready': {
      return found.key;
    }
    case 'key-missing': {
      throw new StoreKeyMissingError(path);
    }
    case 'key-mismatch': {
      throw new StoreKeyMismatchError(path);
    }
    case 'held': {
      throw new RestoreHoldError(path, found.reason);
    }
    case 'new':
    case 'leftover':
    case 'file-behind': {
      // Each is settled under the write lock before a finding reaches here.
      throw new Error('The store was neither made nor settled before it was opened.');
    }
    default: {
      const _exhaustive: never = found;
      return _exhaustive;
    }
  }
}

/**
 * The store key of a database whose files agree with it, making the key and the trust file of a
 * database that records none and has neither, and bringing the trust file up after a raise that
 * stopped before it wrote the file. Throws `StoreKeyMissingError`, `StoreKeyMismatchError`, or
 * `RestoreHoldError` otherwise. A check that finds a difference takes
 * the database's write lock and looks again, so it must not run inside a caller's transaction.
 */
export function checkStore(database: Database): StoreKey {
  const found = look(database);
  // Another Hub process may be part way through a pairing or a rotation. Its transaction holds the
  // write lock while its files and the database differ, so look again once it has ended.
  return found.kind === 'ready'
    ? found.key
    : underWriteLock(database, () => keyOrThrow(settled(database), database.filename));
}

/**
 * As `checkStore`, for a caller that already holds the database's write lock in its transaction.
 */
export function checkStoreLocked(database: Database): StoreKey {
  return keyOrThrow(settled(database), database.filename);
}

// Brings the trust file up to the database's count. The caller holds the write lock. Throws
// `RestoreHoldError` when the two disagree by more than a raise that stopped part way.
function writeCount(database: Database): StoreState {
  const path = database.filename;
  const state = readState(database);
  if (state === undefined) {
    throw new RestoreHoldError(path, 'no-key-recorded');
  }
  const found = trustFinding(state, path);
  if (found === 'file-behind') {
    writeTrustFile(trustFilePath(path), state, flushPlatform);
  } else if (found !== undefined) {
    throw new RestoreHoldError(path, found);
  }
  return state;
}

// Raises the database's count in the caller's transaction, which holds the write lock. The file comes
// up first, because another process may have died between its commit and its file write: the
// database would otherwise end two ahead.
function raiseInTransaction(database: Database): void {
  const state = writeCount(database);
  writeState(database, { ...state, count: state.count + 1 });
}

/**
 * Raises the trust count by one, in the database and then in the trust file, before the caller
 * records what `needRaise` names. It commits on its own, so it must not run
 * inside a caller's transaction. When it throws, the caller records nothing, and the Hub still opens.
 * Throws `RestoreHoldError` when the two no longer agree, so a Hub that is running refuses the change
 * once its database was replaced.
 */
export function raiseTrustCount(database: Database): void {
  if (database.inTransaction) {
    throw new Error('The trust count is raised outside the transaction of the change it covers.');
  }
  underWriteLock(database, () => {
    raiseInTransaction(database);
  });
  underWriteLock(database, () => writeCount(database));
}

// Ends a transaction that found it needs a raise, which is made before it runs again.
class RaiseFirstError extends Error {
  override readonly name = 'RaiseFirstError';
}

// The databases in a transaction that a raise can cover, and whether one does already.
const covered = new WeakMap<Database, boolean>();

function covering<T>(database: Database, raised: boolean, work: () => T): T {
  covered.set(database, raised);
  try {
    return underWriteLock(database, work);
  } finally {
    covered.delete(database);
  }
}

/**
 * Runs `record` in one transaction, holding the write lock. When what it records calls `needRaise`,
 * the transaction is undone, the trust count raised, and `record` run once more in a transaction
 * that raises the count again, so `record` must change nothing but the database. It returns once the
 * trust file holds the final count. When only that last write of the file fails, it throws although
 * the record is committed, so a caller must not take a throw to mean that nothing was recorded.
 * Inside another transaction it is part of that one, whose own `recordRaising` makes the raises.
 */
export function recordRaising<T>(database: Database, record: () => T): T {
  if (database.inTransaction) {
    return underWriteLock(database, record);
  }
  try {
    return covering(database, false, record);
  } catch (error) {
    if (!(error instanceof RaiseFirstError)) {
      throw error;
    }
  }
  raiseTrustCount(database);
  const recorded = covering(database, true, () => {
    const result = record();
    raiseInTransaction(database);
    return result;
  });
  underWriteLock(database, () => writeCount(database));
  return recorded;
}

/**
 * Says that the transaction records what a copy of the database made before it must not be without:
 * a pairing, a revocation, an approved access route, or work for a Node. Throws outside `recordRaising`.
 */
export function needRaise(database: Database): void {
  const raised = covered.get(database);
  if (raised === undefined) {
    throw new Error('A record that needs the trust count raised is made through recordRaising.');
  }
  if (!raised) {
    throw new RaiseFirstError();
  }
}

/**
 * Ends the restore hold: gives the database and the trust file a new lineage, so no database
 * copied before now matches the trust file again, and records the identity of the key file's key
 * when the database records none, making a key when none is there. `settle` records, in the same
 * transaction, what the end of the hold makes of the copy. Answers whether the Hub was held; a Hub
 * that was not is left as it is. Throws for a missing or another store's key file.
 */
export function confirmRestore(
  database: Database,
  settle: () => void = () => {},
): { readonly confirmed: boolean } {
  // The new lineage holds every copy made before now, so nothing here needs a raise.
  return covering(database, true, () => {
    settleLeftoverKey(database);
    const path = database.filename;
    const found = look(database);
    if (found.kind === 'key-missing') {
      throw new StoreKeyMissingError(path);
    }
    if (found.kind === 'key-mismatch') {
      throw new StoreKeyMismatchError(path);
    }
    if (found.kind !== 'held') {
      return { confirmed: false };
    }
    const state = readState(database);
    let keyId = state?.keyId;
    if (keyId === undefined) {
      let key: StoreKey | undefined = readKeyFile(storeKeyPath(path));
      if (key === undefined) {
        key = newStoreKey();
        writeKeyFile(storeKeyPath(path), key, flushPlatform);
      }
      keyId = key.id;
    }
    const mark = { count: state?.count ?? 0, lineage: newLineage() };
    writeTrustFile(trustFilePath(path), mark, flushPlatform);
    writeState(database, { ...mark, keyId });
    settle();
    return { confirmed: true };
  });
}
