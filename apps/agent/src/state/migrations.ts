// The migrations of the Agent's state-shift log, `log/agent.db`, in order. They run through the same
// runner as the Hub's database, `migrate` of `@handspike/service/migrations.js`, which reads
// SQLite's `user_version`, backs the database up before it changes, and applies every later
// migration in one `BEGIN IMMEDIATE` transaction. The `Migration` type and the `instant` column
// helper come from the same module, so both programs keep one copy.
//
// The Agent differs from the Hub in one case: a log at a later version than `latestMigration` is
// not refused but moved aside, and the Agent starts a new log (ADR-0040). The caller checks
// `user_version` before it runs the migrations, so the runner's refusal never fires for the Agent.
//
// A migration is never edited once released: a change to the schema is a new migration with the
// next number.

import { instant } from '@handspike/service/migrations.js';
import type { Migration } from '@handspike/service/migrations.js';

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
  {
    name: 'Entry digests and the conflict origin',
    number: 2,
    // ADR-0043. `log_identity` takes a fourth origin, `moved-aside-conflict`: the Agent's log and
    // the Hub's had forked, and the old log went to the folder `moved_aside` names. SQLite cannot
    // change a CHECK, so the table is rebuilt with its row and its triggers as they were. The
    // implicit delete of DROP TABLE fires no trigger.
    //
    // Every entry carries `digest`, the SHA-256 of `entryDigest` in `@handspike/api/report.js`,
    // chained from the entry before it, in lower-case hex. SQLite cannot compute it, so the column
    // admits NULL for the entries written before this migration, which the Agent fills in sequence
    // order when it opens the log, before it appends or reads. A trigger refuses an insert without a
    // digest, and the update trigger now lets one change through: setting a NULL digest, and
    // nothing else, on an entry whose predecessor already has one. Every other update and every
    // delete is refused as before.
    sql: `
      CREATE TABLE log_identity_next (
        singleton INTEGER NOT NULL PRIMARY KEY CHECK (singleton = 1),
        identity TEXT NOT NULL CHECK (length(identity) = 36 AND identity GLOB '${uuidGlob}'),
        ${instant('created_at')},
        origin TEXT NOT NULL CHECK (origin IN ('first-start', 'moved-aside-newer', 'moved-aside-unreadable', 'moved-aside-conflict')),
        moved_aside TEXT CHECK (moved_aside IS NULL OR length(moved_aside) > 0),
        found INTEGER CHECK (found IS NULL OR found >= 1),
        cause TEXT CHECK (cause IS NULL OR length(cause) > 0),
        CHECK (CASE origin
          WHEN 'first-start' THEN moved_aside IS NULL AND found IS NULL AND cause IS NULL
          WHEN 'moved-aside-newer' THEN moved_aside IS NOT NULL AND found IS NOT NULL AND cause IS NULL
          WHEN 'moved-aside-unreadable' THEN moved_aside IS NOT NULL AND found IS NULL AND cause IS NOT NULL
          WHEN 'moved-aside-conflict' THEN moved_aside IS NOT NULL AND found IS NULL AND cause IS NULL
          ELSE 0
        END)
      ) STRICT, WITHOUT ROWID;

      INSERT INTO log_identity_next (singleton, identity, created_at, origin, moved_aside, found, cause)
        SELECT singleton, identity, created_at, origin, moved_aside, found, cause FROM log_identity;

      DROP TABLE log_identity;

      ALTER TABLE log_identity_next RENAME TO log_identity;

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

      ALTER TABLE log_entry ADD COLUMN digest TEXT
        CHECK (digest IS NULL OR (length(digest) = 64 AND digest GLOB '${hex(64)}'));

      CREATE TRIGGER log_entry_carries_a_digest BEFORE INSERT ON log_entry
      WHEN NEW.digest IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'every entry carries its digest');
      END;

      DROP TRIGGER log_entry_refuses_update;

      CREATE TRIGGER log_entry_refuses_update BEFORE UPDATE ON log_entry
      WHEN NOT (
        OLD.digest IS NULL
        AND NEW.digest IS NOT NULL
        AND NEW.sequence IS OLD.sequence
        AND NEW.occurred_at IS OLD.occurred_at
        AND NEW.kind IS OLD.kind
        AND NEW.payload IS OLD.payload
        AND (OLD.sequence = (SELECT MIN(sequence) FROM log_entry)
          OR (SELECT digest FROM log_entry WHERE sequence = OLD.sequence - 1) IS NOT NULL)
      )
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log is append-only');
      END;
    `,
  },
  {
    name: 'The entry kinds this version knows, and entries by run',
    number: 3,
    // ADR-0044. The log takes an entry only of a kind this version knows: `observed`, and the `run`
    // and `operation` entries of a run. A trigger refuses any other kind, so a version that adds a
    // kind adds a migration, and an older Agent moves that log aside as `moved-aside-newer`. Entries
    // written before this migration are all `observed`. The update trigger of migration 2 already
    // refuses a change of kind.
    //
    // The index finds a run's entries by the run its payload names, so the Agent answers a push or a
    // withdrawal from the log alone, the only record of what it accepted or withdrew.
    sql: `
      CREATE TRIGGER log_entry_takes_a_known_kind BEFORE INSERT ON log_entry
      WHEN NEW.kind NOT IN ('observed', 'run', 'operation')
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log takes only the entry kinds its version knows');
      END;

      CREATE INDEX log_entry_by_run ON log_entry (json_extract(payload, '$.run'), sequence)
        WHERE kind IN ('run', 'operation');
    `,
  },
  {
    name: 'Independent attempts and hold transitions in the state-shift log',
    number: 4,
    // A downgrade moves this log aside before it encounters the new kind (ADR-0044).
    sql: `
      DROP TRIGGER log_entry_takes_a_known_kind;
      CREATE TRIGGER log_entry_takes_a_known_kind BEFORE INSERT ON log_entry
      WHEN NEW.kind NOT IN ('observed', 'run', 'operation', 'activity')
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log takes only the entry kinds its version knows');
      END;
      CREATE UNIQUE INDEX activity_outcome ON log_entry (CAST(json_extract(payload, '$.attempt') AS INTEGER))
        WHERE kind = 'activity';
      CREATE INDEX activity_by_subject ON log_entry (json_extract(payload, '$.subject'), sequence)
        WHERE kind = 'activity' AND json_extract(payload, '$.event') IN ('held','hold-changed','cleared');
    `,
  },
  {
    name: 'Scheduled job occurrences in the state-shift log',
    number: 5,
    sql: `
      DROP TRIGGER log_entry_takes_a_known_kind;
      CREATE TRIGGER log_entry_takes_a_known_kind BEFORE INSERT ON log_entry
      WHEN NEW.kind NOT IN ('observed', 'run', 'operation', 'activity', 'occurrence')
      BEGIN
        SELECT RAISE(ABORT, 'the state-shift log takes only the entry kinds its version knows');
      END;
      CREATE INDEX occurrence_installation ON log_entry (json_extract(payload, '$.installation'))
        WHERE kind = 'occurrence';
    `,
  },
];

/** The number of the newest migration this Agent knows. */
export const latestMigration = migrations.length;
