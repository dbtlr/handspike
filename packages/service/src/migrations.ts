// The runner for a program's SQLite database migrations, shared by the Hub and the Agent. It
// reads SQLite's `user_version`, and when a later migration exists it first backs the database up,
// outside any transaction since `VACUUM INTO` cannot run in one. A database that holds nothing
// yet, such as a new one, is not backed up. The backup copies the database into a new folder
// beside it that only its owner can enter, named for this run alone, reads the copy's
// `user_version`, and renames the copy out to `<database>.pre-<n>`, where `n` is the first
// migration the copy lacks, replacing any file of that name; a copy that lacks none is deleted,
// and the folder is removed, unless the program is killed during the copy, which leaves it, still
// private. A copy is published only once it is whole, and is always named for what it holds, even
// when another process migrated between the two reads. The runner then applies every later
// migration inside one `BEGIN IMMEDIATE` transaction that reads `user_version` again and sets it
// to each one's number, so a second process starting at the same moment waits rather than
// applying them twice, and applying them again changes nothing. When another connection committed
// between the backup and that transaction, the runner takes the backup again, so the backup lacks
// nothing the migration found. A database at a later version
// than the newest migration, at either read, is refused. A migration is never edited once
// released: a change to the schema is a new migration with the next number.

import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { instantSchema } from '@handspike/api/report.js';
import { EX_CONFIG, FatalError } from '@loomcli/core';

export type Migration = {
  /** What the migration does, in a few words. */
  readonly name: string;
  /** Its position in `migrations`, counting from 1. A test holds the two together. */
  readonly number: number;
  readonly sql: string;
};

// A time column holds an ISO 8601 instant in UTC with milliseconds, such as
// 2026-11-30T23:55:34.434Z, the form `Date.prototype.toISOString` writes. One form makes text
// order time order, and the CHECK refuses any other. It compares with IS, not =, because strftime
// gives NULL for text it cannot read, and a CHECK that is NULL passes. The `+0 seconds` modifier
// makes strftime normalize the date, so an impossible one such as 2026-02-31 is refused on every
// SQLite version, not only on those that refuse it unnormalized.
export const instant = (column: string): string =>
  `${column} TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column})`;

/** A time column as `instant` makes it, that may also hold NULL, for a time not yet reached. */
export const optionalInstant = (column: string): string =>
  `${column} TEXT CHECK (${column} IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column})`;

/**
 * Throws `RangeError`, naming the value as `name`, for a time that is not an instant in the form an
 * `instant` column holds: `toISOString` form, a date that exists, years 0000 to 9999. A store calls
 * it before it writes, so a mistake surfaces as a sentence, not as a constraint failure.
 */
export function assertInstant(name: string, value: string): void {
  if (!instantSchema.safeParse(value).success) {
    throw new RangeError(
      `${name} must be an ISO 8601 instant in UTC with milliseconds, such as 2026-11-30T23:55:34.434Z, not ${JSON.stringify(value)}.`,
    );
  }
}

/** SQLite's `user_version`: the number of the last migration applied, 0 for a new database. */
export function userVersion(database: Database): number {
  const row = database.query<{ user_version: number }, []>('PRAGMA user_version').get();
  return row?.user_version ?? 0;
}

/**
 * The database holds a later version than this program knows, so an older one has been put back.
 * The message names the backup `<database>.pre-<known + 1>`, which holds the database at the
 * version this program knows, when that file exists.
 */
export class DatabaseNewerError extends FatalError {
  static override readonly code = 'database-newer';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, found: number, known: number) {
    const backup = `${path}.pre-${known + 1}`;
    const way = existsSync(backup)
      ? `Run the version of the program that wrote it, or restore the backup ${backup}, which holds the database at version ${known}.`
      : 'Run the version of the program that wrote it.';
    super(
      `The database ${path} is at version ${found}, newer than version ${known}, the newest this program knows. ${way}`,
    );
    this.name = 'DatabaseNewerError';
  }
}

// Throws `DatabaseNewerError` when the database is at a later version than `list` holds.
function refuseNewer(database: Database, found: number, list: readonly Migration[]): void {
  if (found > list.length) {
    throw new DatabaseNewerError(database.filename, found, list.length);
  }
}

function hasContent(database: Database): boolean {
  return database.query('SELECT 1 FROM sqlite_schema LIMIT 1').get() !== null;
}

/**
 * Names a finished copy of the database for the first migration the copy lacks, in the folder of
 * `databasePath`, replacing any file of that name. A copy that lacks none is deleted. The copy's
 * own `user_version` decides, not the one the runner read before the copy was made.
 */
export function publishBackup(
  databasePath: string,
  copyPath: string,
  list: readonly Migration[],
): void {
  const copy = new Database(copyPath, { strict: true });
  let held: number;
  try {
    held = userVersion(copy);
  } finally {
    copy.close();
  }
  if (held >= list.length) {
    unlinkSync(copyPath);
    return;
  }
  chmodSync(copyPath, 0o600);
  renameSync(copyPath, `${databasePath}.pre-${held + 1}`);
}

// Backs the database up when it holds anything. `VACUUM INTO` cannot run in a transaction, so
// this runs before the one that applies the migrations. The copy is written into a new folder
// that only its owner can enter, so two Hubs never share one and no other account reads the copy
// or its journal even when a run dies midway, and published by a rename once it is whole, so a
// reader of `<database>.pre-*` never sees half a copy.
function backUp(database: Database, list: readonly Migration[]): void {
  if (!hasContent(database)) {
    return;
  }
  const databasePath = database.filename;
  const folder = mkdtempSync(join(dirname(databasePath), `${basename(databasePath)}.backup-`));
  try {
    const copy = join(folder, 'copy');
    database.run('VACUUM INTO ?', [copy]);
    publishBackup(databasePath, copy, list);
  } finally {
    rmSync(folder, { force: true, recursive: true });
  }
}

// SQLite's `data_version`, which changes when another connection commits.
const dataVersion = (database: Database) =>
  database.query<{ data_version: number }, []>('PRAGMA data_version').get()?.data_version;

// Backs the database up and takes its write lock with nothing committed in between, unless another
// process brought the database to the end of `list` meanwhile, which leaves nothing to back up.
function lockBackedUp(database: Database, list: readonly Migration[]): void {
  for (;;) {
    const before = dataVersion(database);
    backUp(database, list);
    database.run('BEGIN IMMEDIATE');
    if (dataVersion(database) === before || userVersion(database) >= list.length) {
      return;
    }
    database.run('ROLLBACK');
  }
}

/**
 * Applies every migration of `list` the database lacks, after a backup, and returns the numbers
 * it applied. Applying nothing writes nothing. Throws `DatabaseNewerError` when the database is
 * at a later version than `list` holds.
 */
export function migrate(database: Database, list: readonly Migration[]): number[] {
  const found = userVersion(database);
  refuseNewer(database, found, list);
  if (found === list.length) {
    return [];
  }
  lockBackedUp(database, list);
  try {
    const held = userVersion(database);
    refuseNewer(database, held, list);
    const applied: number[] = [];
    for (const migration of list.slice(held)) {
      database.run(migration.sql);
      // `PRAGMA` takes no bound parameter; the number is the migration's own integer.
      database.run(`PRAGMA user_version = ${migration.number}`);
      applied.push(migration.number);
    }
    database.run('COMMIT');
    return applied;
  } catch (error) {
    // SQLite rolls a transaction back by itself after some errors, such as a full disk, so the
    // runner rolls back only an open one. The migration's error is the one reported, even when
    // the rollback fails too.
    if (database.inTransaction) {
      try {
        database.run('ROLLBACK');
      } catch {
        // The transaction ends with the connection; the migration's error says why it failed.
      }
    }
    throw error;
  }
}
