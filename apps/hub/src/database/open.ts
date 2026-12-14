import { Database, SQLiteError } from 'bun:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import { migrate, userVersion } from '@handspike/service/migrations.js';
import { EX_NOINPUT, FatalError, escapeControlCharacters } from '@loomcli/core';

import { checkStore } from '../store/state.js';
import { holdKey } from '../store/store.js';
import { latestMigration, migrations } from './migrations.js';

// Opening the Hub's database: the folder, the connection's settings, the backup, the
// migrations, and the check of the store's files, in that order.

/** How long, in milliseconds, a statement waits for another connection's lock. */
const busyTimeout = 5000;

// Switches the database to the write-ahead log. SQLite does not wait out another connection's
// lock for the switch, as it does for a statement under `busy_timeout`, so a second Hub opening
// the same new database at the same moment retries it for as long as a statement would wait.
function useWriteAheadLog(database: Database): void {
  // A monotonic clock, so a correction of the wall clock cannot stretch or cut the wait.
  const deadline = performance.now() + busyTimeout;
  for (;;) {
    try {
      database.run('PRAGMA journal_mode = WAL');
      return;
    } catch (error) {
      if (
        !(error instanceof SQLiteError && error.code === 'SQLITE_BUSY') ||
        performance.now() > deadline
      ) {
        throw error;
      }
      Bun.sleepSync(10);
    }
  }
}

// Whether nothing is at `path`. A folder that cannot be searched is not a missing file, so only
// ENOENT counts; `existsSync` would answer false for both.
function isGone(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT';
  }
}

/**
 * Opens the Hub's database at `path`, making its folder and the file unless `create` is false, and
 * brings it to the latest migration, backing it up first when it must change. With `create` false, a
 * missing file throws `NoHubDatabaseError` and nothing is made, even when the file goes between a
 * check and the open. Throws `DatabaseNewerError` when a later Hub has
 * migrated it past what this one knows.
 *
 * It then checks the store's files against the database (ADR-0052), making them for a database
 * that has none, and throws `StoreKeyMissingError`, `StoreKeyMismatchError`, or `RestoreHoldError`
 * when they disagree, so no command works on a database that may have been restored. Only the
 * `store` commands, which repair those files, pass `store: 'unchecked'`.
 */
export function openDatabase(
  path: string,
  {
    create = true,
    store = 'checked',
  }: { readonly create?: boolean; readonly store?: 'checked' | 'unchecked' } = {},
): Database {
  // The database holds what every Node reported, so only the Hub's own account may read it.
  // SQLite gives the log files it creates the database file's mode, but reuses ones a crash left
  // behind as they are, so those are closed too before the Hub writes to them. A folder made here
  // is the owner's alone; a folder that already exists, such as one an operator named, keeps its
  // mode.
  if (create) {
    mkdirSync(dirname(path), { mode: 0o700, recursive: true });
    closeSync(openSync(path, 'a', 0o600));
  }
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    if (!create && error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new NoHubDatabaseError(path);
    }
    throw error;
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      chmodSync(`${path}${suffix}`, 0o600);
    } catch (error) {
      // Absent, or removed by another Hub closing the database just now: nothing to close.
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
  }
  let database: Database;
  try {
    database = new Database(path, { create, strict: true });
  } catch (error) {
    // The file went between the check above and the open. SQLite gives SQLITE_CANTOPEN for other
    // causes too, so only a file that is gone is the missing database.
    if (
      !create &&
      error instanceof SQLiteError &&
      error.code === 'SQLITE_CANTOPEN' &&
      isGone(path)
    ) {
      throw new NoHubDatabaseError(path);
    }
    throw error;
  }
  try {
    database.run(`PRAGMA busy_timeout = ${busyTimeout}`);
    // SQLite checks a `REFERENCES` clause only on a connection that turns the check on.
    database.run('PRAGMA foreign_keys = ON');
    // A deleted row or a dropped table is overwritten with zeros, not left in a freed page, so
    // what the Hub deletes is gone from the file. Some builds of SQLite leave this off.
    database.run('PRAGMA secure_delete = ON');
    useWriteAheadLog(database);
    if (migrate(database, migrations).length > 0) {
      // The log still holds the pages the migrations replaced, such as the plain Hub credentials
      // the store's migration deleted. Writing it back and emptying it leaves them in no file.
      database.run('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    if (store === 'checked') {
      holdKey(database, checkStore(database));
    }
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Why the database cannot serve, in one sentence, or `undefined` when it is open and at the
 * latest migration. Health answers 503 with the sentence.
 */
export function databaseReadiness(database: Database): string | undefined {
  try {
    const found = userVersion(database);
    return found === latestMigration
      ? undefined
      : `The database is at migration ${found}, not the latest, ${latestMigration}.`;
  } catch {
    return 'The database is not open or cannot be read.';
  }
}

/**
 * The node commands found no database where they looked. `serve` makes the database; pairing or
 * revoking into a new one would issue credentials the running Hub never sees.
 */
export class NoHubDatabaseError extends FatalError {
  static override readonly code = 'no-hub-database';
  static override readonly exitCode = EX_NOINPUT;

  constructor(path: string) {
    super(
      `No Hub database at ${escapeControlCharacters(path)}. Start the Hub once to make it, or pass the Hub's database with --database.`,
    );
    this.name = 'NoHubDatabaseError';
  }
}

/**
 * Opens the Hub's database at `path` as `openDatabase` does, but only when it exists: a node command
 * never makes one. Throws `NoHubDatabaseError` otherwise.
 */
export function openExistingDatabase(path: string): Database {
  return openDatabase(path, { create: false });
}
