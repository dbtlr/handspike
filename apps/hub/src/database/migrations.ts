// The Hub database's migrations, in order. The runner reads SQLite's `user_version`, and when a
// later migration exists it first backs the database up, outside any transaction since
// `VACUUM INTO` cannot run in one. A database that holds nothing yet, such as a new one, is not
// backed up. The backup copies the database into a new folder beside it that only its owner can
// enter, named for this run alone, reads the copy's `user_version`, and renames the copy out to
// `hub.db.pre-<n>`, where `n` is the first migration the copy lacks, replacing any file of that
// name; a copy that lacks none is deleted, and the folder is removed, unless the Hub is killed
// during the copy, which leaves it, still private. A copy is published
// only once it is whole, and is always named for what it holds, even when another Hub migrated
// between the two reads. The runner then applies every later migration inside one
// `BEGIN IMMEDIATE` transaction that reads `user_version` again and sets it to each one's number,
// so a second Hub starting at the same moment waits rather than applying them twice, and
// applying them again changes nothing. A database at a later version than the newest migration,
// at either read, is refused. A migration is never edited once released: a change to the schema
// is a new migration with the next number.

import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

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
const instant = (column: string): string =>
  `${column} TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column})`;

export const migrations: readonly Migration[] = [
  {
    name: 'Node state and the state-shift log',
    number: 1,
    // Node state (ADR-0003): the current observed state of each Node, one row per Node. `state`
    // is a JSON object in the form capture records. `observed_at` is when the Agent observed it,
    // so a report that arrives late never replaces a newer one.
    //
    // Text order is time order only for years 0000 to 9999, the years strftime reads, so the
    // CHECK refuses the six-digit years toISOString writes outside them.
    //
    // The state-shift log (ADR-0003): an append-only record of every change to each Node's state.
    // The Agent keeps its own log and replays it to the Hub, so the same entry can arrive more
    // than once. An entry is identified by the Node, the identity of the Agent's log, and the
    // entry's sequence number in that log. An Agent starts a new log identity whenever its
    // sequence numbers start again, such as after moving aside local state it cannot read
    // (ADR-0040). Triggers refuse every update, every delete, and every insert under a key
    // already held, the last because `INSERT OR REPLACE` would otherwise delete the old row
    // without firing the delete trigger. `arrival` counts entries in the order the Hub recorded
    // them, one more than the largest before, so the order of arrival never depends on a clock.
    // `arrival` is a second key, so the held-key trigger refuses a held arrival as well. The
    // table has no rowid, so no replace can reach a row through any other key. The held-key
    // trigger also aborts `INSERT OR IGNORE` and `ON CONFLICT DO NOTHING` on a held key, so a
    // writer reads the key before it inserts.
    sql: `
      CREATE TABLE node_state (
        node TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (json_valid(state) AND json_type(state) = 'object'),
        ${instant('observed_at')},
        ${instant('recorded_at')}
      ) STRICT;

      CREATE TABLE state_shift (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 9007199254740991),
        ${instant('occurred_at')},
        ${instant('recorded_at')},
        kind TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        arrival INTEGER NOT NULL UNIQUE CHECK (arrival >= 1),
        PRIMARY KEY (node, log, sequence)
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER state_shift_refuses_a_held_key BEFORE INSERT ON state_shift
      WHEN EXISTS (
        SELECT 1 FROM state_shift
        WHERE node = NEW.node AND log = NEW.log AND sequence = NEW.sequence
      ) OR EXISTS (SELECT 1 FROM state_shift WHERE arrival = NEW.arrival)
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER state_shift_refuses_update BEFORE UPDATE ON state_shift
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER state_shift_refuses_delete BEFORE DELETE ON state_shift
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;
    `,
  },
];

/** SQLite's `user_version`: the number of the last migration applied, 0 for a new database. */
export function userVersion(database: Database): number {
  const row = database.query<{ user_version: number }, []>('PRAGMA user_version').get();
  return row?.user_version ?? 0;
}

/** The number of the newest migration of the Hub's own list. */
export const latestMigration = migrations.length;

/**
 * The database holds a later version than this Hub knows, so an older Hub has been put back. The
 * message names the backup `<database>.pre-<known + 1>`, which holds the database at the version
 * this Hub knows, when that file exists.
 */
export class DatabaseNewerError extends FatalError {
  static override readonly code = 'database-newer';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, found: number, known: number) {
    const backup = `${path}.pre-${known + 1}`;
    const way = existsSync(backup)
      ? `Run the version of the Hub that wrote it, or restore the backup ${backup}, which holds the database at version ${known}.`
      : 'Run the version of the Hub that wrote it.';
    super(
      `The database ${path} is at version ${found}, newer than version ${known}, the newest this Hub knows. ${way}`,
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
// reader of `hub.db.pre-*` never sees half a copy.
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

/**
 * Applies every migration of `list` the database lacks, after a backup, and returns the numbers
 * it applied. Applying nothing writes nothing. Throws `DatabaseNewerError` when the database is
 * at a later version than `list` holds.
 */
export function migrate(database: Database, list: readonly Migration[] = migrations): number[] {
  const found = userVersion(database);
  refuseNewer(database, found, list);
  if (found === list.length) {
    return [];
  }
  backUp(database, list);
  database.run('BEGIN IMMEDIATE');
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
