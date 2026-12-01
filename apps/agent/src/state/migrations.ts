// The migrations of the Agent's state-shift log, `agent.db`, in order. They run through the same
// runner as the Hub's database, which reads SQLite's `user_version`, backs the database up before
// it changes, and applies every later migration in one `BEGIN IMMEDIATE` transaction. The runner
// and the `instant` column helper below move from `apps/hub/src/database/` to the shared service
// package, so both programs keep one copy.
//
// The Agent differs from the Hub in one case: a log at a later version than `latestMigration` is
// not refused but moved aside, and the Agent starts a new log (ADR-0040). The caller checks
// `user_version` before it runs the migrations, so the runner's refusal never fires for the Agent.
//
// A migration is never edited once released: a change to the schema is a new migration with the
// next number.

/** One migration of the state-shift log. The shape is the Hub's `Migration`, shared once moved. */
export type Migration = {
  /** What the migration does, in a few words. */
  readonly name: string;
  /** Its position in `migrations`, counting from 1. A test holds the two together. */
  readonly number: number;
  readonly sql: string;
};

// A time column holds an ISO 8601 instant in UTC with milliseconds, the form
// `Date.prototype.toISOString` writes, and the CHECK refuses any other, as the Hub's columns do.
const instant = (column: string): string =>
  `${column} TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '+0 seconds') IS ${column})`;

export const migrations: readonly Migration[] = [
  {
    name: 'The log identity and the state-shift log',
    number: 1,
    // `log_identity` holds one row: the log's random identity, when the log was created, and why
    // it was created from scratch. `origin` is `first-start` when no log was there,
    // `moved-aside-newer` when a later version had written the one there, and
    // `moved-aside-unreadable` when SQLite could not read it as a database. `moved_aside` names the
    // folder the old log went to, and is null for `first-start`. The Agent reports the origin with
    // the new identity, so the Hub can record the gap in the Node's history (ADR-0040).
    //
    // `log_entry` is the Agent's own state-shift log (ADR-0003). `sequence` counts from 1 in the
    // order the Agent recorded entries. AUTOINCREMENT keeps SQLite from ever handing out a sequence
    // again, even after the entries the Hub has recorded are pruned, so a sequence names one entry
    // for the life of the log identity. A trigger refuses every update, so an entry the Hub may
    // already hold never changes. `occurred_at` is when the Agent recorded the change; `kind` and
    // `payload` are what changed, `payload` being JSON.
    sql: `
      CREATE TABLE log_identity (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        identity TEXT NOT NULL,
        ${instant('created_at')},
        origin TEXT NOT NULL CHECK (origin IN ('first-start', 'moved-aside-newer', 'moved-aside-unreadable')),
        moved_aside TEXT,
        CHECK ((origin = 'first-start') = (moved_aside IS NULL))
      ) STRICT;

      CREATE TABLE log_entry (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT CHECK (sequence BETWEEN 1 AND 9007199254740991),
        ${instant('occurred_at')},
        kind TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload))
      ) STRICT;

      CREATE TRIGGER log_entry_refuses_update BEFORE UPDATE ON log_entry
      BEGIN
        SELECT RAISE(ABORT, 'a state-shift log entry never changes');
      END;
    `,
  },
];

/** The number of the newest migration this Agent knows. */
export const latestMigration = migrations.length;
