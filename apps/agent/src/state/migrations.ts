// The migrations of the Agent's state-shift log, `log/agent.db`, in order. They run through the same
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

// A lowercase UUID, as `crypto.randomUUID` writes one: 36 characters in GLOB's classes.
const hex = (count: number): string => '[0-9a-f]'.repeat(count);
const uuidGlob = [hex(8), hex(4), hex(4), hex(4), hex(12)].join('-');

export const migrations: readonly Migration[] = [
  {
    name: 'The log identity and the state-shift log',
    number: 1,
    // `log_identity` holds exactly one row: the log's random identity, when the log was created,
    // and why it was created from scratch. `origin` is `first-start` when no log was there,
    // `moved-aside-newer` when a later version had written the one there, and
    // `moved-aside-unreadable` when the one there could not be read or had no identity.
    // `moved_aside` names the folder, under `moved-aside/`, that the old log went to; `found` is the
    // old log's `user_version` for `moved-aside-newer`; `cause` says why for
    // `moved-aside-unreadable`, as SQLite's primary result code or `no-log-identity`. The CHECK ties
    // each to its origin and refuses NULL where the origin needs a value. The row is written once,
    // in the transaction that creates the log, and triggers refuse a second row (an
    // `INSERT OR REPLACE` included, since the BEFORE INSERT trigger fires before the conflict is
    // resolved), every update, and every delete.
    //
    // `log_entry` is the Agent's own state-shift log (ADR-0003). `sequence` counts from 1 in the
    // order the Agent recorded entries, and the writer gives each insert the next one, one above
    // the largest held. The table has no rowid, so no sequence is ever handed out by SQLite, and no
    // `sqlite_sequence` row exists to reset. Triggers refuse an insert whose sequence is not the
    // next one, which also refuses `INSERT OR REPLACE` on a held sequence, and every update and
    // delete, so an entry the Hub may already hold never changes and no sequence names two
    // entries. Pruning what the Hub has recorded is the report protocol's, as a later migration.
    sql: `
      CREATE TABLE log_identity (
        singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
        identity TEXT NOT NULL CHECK (length(identity) = 36 AND identity GLOB '${uuidGlob}'),
        ${instant('created_at')},
        origin TEXT NOT NULL CHECK (origin IN ('first-start', 'moved-aside-newer', 'moved-aside-unreadable')),
        moved_aside TEXT CHECK (moved_aside IS NULL OR length(moved_aside) > 0),
        found INTEGER CHECK (found IS NULL OR found >= 1),
        cause TEXT CHECK (cause IS NULL OR length(cause) > 0),
        CHECK (CASE origin
          WHEN 'first-start' THEN moved_aside IS NULL AND found IS NULL AND cause IS NULL
          WHEN 'moved-aside-newer' THEN moved_aside IS NOT NULL AND found IS NOT NULL AND cause IS NULL
          WHEN 'moved-aside-unreadable' THEN moved_aside IS NOT NULL AND found IS NULL AND cause IS NOT NULL
          ELSE 0
        END)
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER log_identity_refuses_a_second_row BEFORE INSERT ON log_identity
      WHEN EXISTS (SELECT 1 FROM log_identity)
      BEGIN
        SELECT RAISE(ABORT, 'a log has one identity');
      END;

      CREATE TRIGGER log_identity_refuses_update BEFORE UPDATE ON log_identity
      BEGIN
        SELECT RAISE(ABORT, 'a log identity never changes');
      END;

      CREATE TRIGGER log_identity_refuses_delete BEFORE DELETE ON log_identity
      BEGIN
        SELECT RAISE(ABORT, 'a log identity never changes');
      END;

      CREATE TABLE log_entry (
        sequence INTEGER NOT NULL PRIMARY KEY CHECK (sequence BETWEEN 1 AND 9007199254740991),
        ${instant('occurred_at')},
        kind TEXT NOT NULL CHECK (length(kind) > 0),
        payload TEXT NOT NULL CHECK (json_valid(payload))
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER log_entry_takes_the_next_sequence BEFORE INSERT ON log_entry
      WHEN NEW.sequence IS NOT (SELECT COALESCE(MAX(sequence), 0) + 1 FROM log_entry)
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER log_entry_refuses_update BEFORE UPDATE ON log_entry
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;

      CREATE TRIGGER log_entry_refuses_delete BEFORE DELETE ON log_entry
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;
    `,
  },
];

/** The number of the newest migration this Agent knows. */
export const latestMigration = migrations.length;
