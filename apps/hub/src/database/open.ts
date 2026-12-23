import { Database, SQLiteError } from 'bun:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import { migrate, userVersion } from '@handspike/service/migrations.js';
import { EX_NOINPUT, EX_TEMPFAIL, FatalError, escapeControlCharacters } from '@loomcli/core';

import { claimServeFolder, HubAlreadyServingError } from '../local/listener.js';
import type { ServeFolder } from '../local/listener.js';
import { serveFolder, serveSocketFile } from '../local/paths.js';
import { checkStore } from '../store/state.js';
import { holdKey } from '../store/store.js';
import { latestMigration, migrations } from './migrations.js';

// Opening the Hub's database: the folder, the connection's settings, the backup, the
// migrations, the rebuild a migration left owed, and the check of the store's files, in that order.
// Only the process that holds the lock of the `serve` folder migrates, so no database changes under
// a Hub that serves it: `serve` takes the lock first and keeps it, and any other command takes it for
// the migration alone.
//
// Every connection sets `synchronous = FULL`, `fullfsync = ON` and `checkpoint_fullfsync = ON`, as the
// Agent's log does, so a commit the Hub acted on survives a power loss. The two `fullfsync` settings
// matter on macOS, where an ordinary sync leaves data in the drive's cache.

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

// Makes the folder and the file unless `create` is false, and closes the files to other accounts.
function ownFiles(path: string, create: boolean): void {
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
}

// Claims the serve folder, waiting for a holder with no socket, which is a command that changes the
// database or a Hub that starts or stops, as long as a statement waits for a lock. Gives nothing once
// `settled` says that the claim is no longer needed.
function claimWhenFree(path: string, settled: () => boolean): ServeFolder | undefined {
  const deadline = performance.now() + busyTimeout;
  for (;;) {
    try {
      return claimServeFolder(path);
    } catch (error) {
      if (!(error instanceof HubAlreadyServingError)) {
        throw error;
      }
      if (settled()) {
        return undefined;
      }
      if (existsSync(serveSocketFile(serveFolder(path))) || performance.now() > deadline) {
        throw error;
      }
      Bun.sleepSync(10);
    }
  }
}

function bringToLatest(database: Database, path: string, serving: boolean): void {
  // Another process can bring the database to the latest migration while this one waits.
  const atLatest = () => userVersion(database) >= latestMigration;
  const claimed = serving || atLatest() ? undefined : claimWhenFree(path, atLatest);
  try {
    migrate(database, migrations);
    rebuildWhenOwed(database);
  } finally {
    claimed?.release();
  }
}

/**
 * Claims the serve folder of the Hub's database at `path` and then opens the database as
 * `openDatabase` does, making it when it is missing. Throws `HubAlreadyServingError`, with nothing
 * changed, when another Hub serves the database or a command still changes it after the wait. The caller releases the folder once it has closed the
 * database.
 */
export function openToServe(path: string): {
  readonly claimed: ServeFolder;
  readonly database: Database;
} {
  // The folder is found through the file's real path, so the file must exist first.
  ownFiles(path, true);
  const claimed = claimWhenFree(path, () => false)!;
  try {
    return { claimed, database: openDatabase(path, { serving: true }) };
  } catch (error) {
    claimed.release();
    throw error;
  }
}

/**
 * Opens the Hub's database at `path`, making its folder and the file unless `create` is false, and
 * brings it to the latest migration, backing it up first when it must change. With `create` false, a
 * missing file throws `NoHubDatabaseError` and nothing is made, even when the file goes between a
 * check and the open. Throws `DatabaseNewerError` when a later Hub has
 * migrated it past what this one knows, and `HubAlreadyServingError` when it must change while a Hub
 * serves it. `serving` says that the caller itself holds the serve folder.
 *
 * It then rebuilds the file when a migration left that owed, and throws
 * `PlainCredentialsRemainError` when another process stops it. Last, it checks the store's files
 * against the database, making them for a database
 * that has none, and throws `StoreKeyMissingError`, `StoreKeyMismatchError`, or `RestoreHoldError`
 * when they disagree, so no command works on a database that may have been restored. Only the
 * `store` commands, which repair those files, pass `store: 'unchecked'`.
 */
export function openDatabase(
  path: string,
  {
    create = true,
    serving = false,
    store = 'checked',
  }: {
    readonly create?: boolean;
    readonly serving?: boolean;
    readonly store?: 'checked' | 'unchecked';
  } = {},
): Database {
  ownFiles(path, create);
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
    database.run('PRAGMA synchronous = FULL');
    database.run('PRAGMA fullfsync = ON');
    database.run('PRAGMA checkpoint_fullfsync = ON');
    // SQLite checks a `REFERENCES` clause only on a connection that turns the check on.
    database.run('PRAGMA foreign_keys = ON');
    // A deleted row or a dropped table is overwritten with zeros, not left in a freed page, so
    // what the Hub deletes is gone from the file. Some builds of SQLite leave this off.
    database.run('PRAGMA secure_delete = ON');
    useWriteAheadLog(database);
    bringToLatest(database, path, serving);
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
 * The database still holds, in a freed page or in its log, Hub credentials that an earlier version
 * kept in plain form, and the Hub could not remove them because another process has the database
 * open. Nothing works on the database until a later open has removed them.
 */
export class PlainCredentialsRemainError extends FatalError {
  static override readonly code = 'plain-credentials-remain';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(path: string) {
    super(
      `The Hub could not finish removing the plain Hub credentials an earlier version kept in ${escapeControlCharacters(path)}, because another process has the database open. Stop every other program that reads it, then run the command again.`,
    );
    this.name = 'PlainCredentialsRemainError';
  }
}

// Rebuilds the database file and empties its log when a migration left that owed. A
// table that shrank before it was dropped left its old rows in pages the database had already
// freed, which no later delete overwrites, and the log holds the pages the migration replaced.
// `VACUUM` writes the file anew without the freed pages, and the checkpoint copies that into the
// file and truncates the log. A reader in another process can stop the checkpoint, which reports
// it and does not throw. The row that says the rebuild is owed is deleted only once both are
// done, so an open that could not finish is finished by the next.
function rebuildWhenOwed(database: Database): void {
  if (database.query('SELECT 1 FROM owed_rebuild').get() === null) {
    return;
  }
  try {
    database.run('VACUUM');
    const checkpoint = database
      .query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)')
      .get();
    if (checkpoint?.busy !== 0) {
      throw new PlainCredentialsRemainError(database.filename);
    }
  } catch (error) {
    if (error instanceof SQLiteError && error.code?.startsWith('SQLITE_BUSY') === true) {
      throw new PlainCredentialsRemainError(database.filename);
    }
    throw error;
  }
  database.run('DELETE FROM owed_rebuild');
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
