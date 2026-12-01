// The Hub database's migrations, in order. The runner reads SQLite's `user_version`, and when a
// later migration exists it first backs the database up, outside any transaction since
// `VACUUM INTO` cannot run in one: it copies the database to a partial file named for its own
// process, reads the copy's `user_version`, and renames the copy to `hub.db.pre-<n>`, where `n` is
// the first migration the copy lacks, replacing any file of that name; a copy that lacks none is
// deleted. A copy is published only once it is whole, and is always named for what it holds, even
// when another Hub migrated between the two reads. The runner then applies every later
// migration inside one `BEGIN IMMEDIATE` transaction that reads `user_version` again and sets it to
// each one's number, so a second Hub starting at the same moment waits rather than applying them
// twice, and applying them again changes nothing. A migration is never edited once released: a
// change to the schema is a new migration with the next number.

import { Database } from 'bun:sqlite';
import { chmodSync, renameSync, rmSync, unlinkSync } from 'node:fs';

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
    // The table has no rowid, so no replace can reach a row
    // through one under another key. The held-key trigger also aborts `INSERT OR IGNORE` and
    // `ON CONFLICT DO NOTHING` on a held key, so a writer reads the key before it inserts.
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
      )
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

// Backs the database up when a later migration exists and it holds anything. `VACUUM INTO` cannot
// run in a transaction, so this runs before the one that applies the migrations. The copy is
// written to a file named for this run alone, so two Hubs never share one, and published by a
// rename once it is whole, so a reader of `hub.db.pre-*` never sees half a copy.
function backUp(database: Database, list: readonly Migration[]): void {
  const databasePath = database.filename;
  if (databasePath === '' || databasePath === ':memory:' || !hasContent(database)) {
    return;
  }
  const partial = `${databasePath}.partial-${Bun.randomUUIDv7()}`;
  rmSync(partial, { force: true });
  try {
    database.run('VACUUM INTO ?', [partial]);
    publishBackup(databasePath, partial, list);
  } finally {
    rmSync(partial, { force: true });
  }
}

/**
 * Applies every migration of `list` the database lacks, after a backup, and returns the numbers
 * it applied. Applying nothing writes nothing.
 */
export function migrate(database: Database, list: readonly Migration[] = migrations): number[] {
  if (userVersion(database) >= list.length) {
    return [];
  }
  backUp(database, list);
  database.run('BEGIN IMMEDIATE');
  try {
    const applied: number[] = [];
    for (const migration of list.slice(userVersion(database))) {
      database.run(migration.sql);
      // `PRAGMA` takes no bound parameter; the number is the migration's own integer.
      database.run(`PRAGMA user_version = ${migration.number}`);
      applied.push(migration.number);
    }
    database.run('COMMIT');
    return applied;
  } catch (error) {
    database.run('ROLLBACK');
    throw error;
  }
}
