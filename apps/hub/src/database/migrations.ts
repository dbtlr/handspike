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
