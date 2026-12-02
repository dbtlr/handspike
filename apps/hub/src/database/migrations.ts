// The Hub database's migrations, in order. They run through the runner of `@handspike/service`,
// which backs the database up before it changes and applies every later migration in one
// transaction. A migration is never edited once released: a change to the schema is a new
// migration with the next number.

import { instant, optionalInstant } from '@handspike/service/migrations.js';
import type { Migration } from '@handspike/service/migrations.js';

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
  {
    name: 'Paired Nodes and their credentials',
    number: 2,
    // The Nodes the Hub has paired and their credentials (ADR-0042). `node` records each Node the
    // Hub has paired, under its identity, once: pairing it again sets `paired_at` anew and clears
    // `revoked_at`, and revoking it sets `revoked_at` and keeps the row, so the Node's state and
    // history stay its own.
    //
    // `credential` holds the SHA-256 of each Node's Agent and CLI credentials, never a credential,
    // one of each kind per Node, so a presented credential is found by its hash. `hub_credential`
    // holds the Hub's own credential for each Agent, which the Hub presents and so keeps whole, in
    // plain form until the encrypted store of ADR-0009 takes it over (see `./hub-credentials.ts`).
    // Revoking a Node deletes its rows in both.
    sql: `
      CREATE TABLE node (
        identity TEXT PRIMARY KEY,
        ${instant('paired_at')},
        ${optionalInstant('revoked_at')}
      ) STRICT;

      CREATE TABLE credential (
        hash TEXT PRIMARY KEY CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),
        node TEXT NOT NULL REFERENCES node (identity),
        kind TEXT NOT NULL CHECK (kind IN ('agent', 'cli')),
        ${instant('issued_at')},
        UNIQUE (node, kind)
      ) STRICT, WITHOUT ROWID;

      CREATE TABLE hub_credential (
        node TEXT PRIMARY KEY REFERENCES node (identity),
        credential TEXT NOT NULL,
        ${instant('issued_at')}
      ) STRICT;
    `,
  },
  {
    name: 'Reports: digests, logs, gaps, last reports, and Node state as a fold',
    number: 3,
    // The report protocol of ADR-0043.
    //
    // `state_shift` gains each entry's `digest`, which chains it to the entries before it in its
    // log. The Hub keeps the Agent's time of the entry in `occurred_at` and its own in
    // `recorded_at`, which is authoritative. An entry recorded before this migration has no
    // digest, so the column takes NULL, but a trigger refuses a new entry without one. The Hub
    // cannot verify a chain against an entry without a digest, so a report that names one is a
    // conflict, and its Agent starts a new log.
    //
    // `node_log` records each log identity the Hub has heard from each Node: when the Agent
    // created it, its origin, which says why the Agent started it from nothing, and when the Hub
    // first heard it. `heard` counts logs in the order the Hub heard them, as `arrival` counts
    // entries, so a Node's current log, the last new log identity the Hub recorded for it, is its
    // log with the greatest `heard`, whatever the Hub's clock did. A log heard before this
    // migration is recorded from its entries, in the order they arrived, without a creation time
    // or an origin, which the Hub never received.
    //
    // `gap` records each break in a Node's history, append-only like `state_shift`: when the Hub
    // heard the new log, the log before it and the last sequence the Hub holds from it, NULL for
    // none, and the new log's identity, creation time, and origin, which give the reason. Only the
    // first log the Hub hears from a Node makes no gap.
    //
    // `node_report` keeps the facts of each Node's last report: when the Hub heard it, the Agent's
    // instance identity, its version and the CLI's, the check-in interval in seconds, the formulas
    // and the completed attempts as JSON arrays, and the last report problem, NULL when the last
    // report brought none.
    //
    // `node_state` is rebuilt as the Node's current log folded in sequence order: each provider's
    // latest `observed` payload, keyed by the provider, with the log and the last sequence it
    // reflects, NULL while none is folded in. Times no longer decide which state is newer. The old
    // rows are dropped, since the Agent's clock ordered them, and each Node with a log gets an
    // empty state over its current log: entries recorded before this migration are not
    // `observed` entries and cannot be folded.
    sql: `
      ALTER TABLE state_shift ADD COLUMN digest TEXT
        CHECK (digest IS NULL OR (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'));

      CREATE TRIGGER state_shift_needs_a_digest BEFORE INSERT ON state_shift
      WHEN NEW.digest IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'a state-shift entry carries its digest');
      END;

      CREATE TABLE node_log (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        ${optionalInstant('created_at')},
        origin TEXT CHECK (origin IS NULL OR (json_valid(origin) AND json_type(origin) = 'object')),
        ${instant('heard_at')},
        heard INTEGER NOT NULL UNIQUE CHECK (heard >= 1),
        PRIMARY KEY (node, log)
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX node_log_in_heard_order ON node_log (node, heard);

      INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
      SELECT first.node, first.log, NULL, NULL, first.recorded_at,
             ROW_NUMBER() OVER (ORDER BY first.arrival)
      FROM state_shift AS first
      WHERE first.arrival = (
        SELECT MIN(arrival) FROM state_shift WHERE node = first.node AND log = first.log
      );

      CREATE TABLE gap (
        node TEXT NOT NULL,
        ${instant('heard_at')},
        previous_log TEXT NOT NULL,
        previous_sequence INTEGER
          CHECK (previous_sequence IS NULL OR previous_sequence BETWEEN 1 AND 9007199254740991),
        log TEXT NOT NULL,
        ${instant('created_at')},
        origin TEXT NOT NULL CHECK (json_valid(origin) AND json_type(origin) = 'object'),
        PRIMARY KEY (node, log),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log),
        FOREIGN KEY (node, previous_log) REFERENCES node_log (node, log)
      ) STRICT, WITHOUT ROWID;

      CREATE TRIGGER gap_refuses_a_held_key BEFORE INSERT ON gap
      WHEN EXISTS (SELECT 1 FROM gap WHERE node = NEW.node AND log = NEW.log)
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TRIGGER gap_refuses_update BEFORE UPDATE ON gap
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TRIGGER gap_refuses_delete BEFORE DELETE ON gap
      BEGIN
        SELECT RAISE(ABORT, 'the gaps of a Node''s history are append-only');
      END;

      CREATE TABLE node_report (
        node TEXT PRIMARY KEY,
        ${instant('heard_at')},
        instance TEXT NOT NULL,
        agent_version TEXT NOT NULL,
        cli_version TEXT,
        interval_seconds INTEGER NOT NULL CHECK (interval_seconds >= 1),
        formulas TEXT NOT NULL CHECK (json_valid(formulas) AND json_type(formulas) = 'array'),
        completed_attempts TEXT NOT NULL
          CHECK (json_valid(completed_attempts) AND json_type(completed_attempts) = 'array'),
        problem TEXT
      ) STRICT;

      DROP TABLE node_state;

      CREATE TABLE node_state (
        node TEXT PRIMARY KEY,
        log TEXT NOT NULL,
        sequence INTEGER CHECK (sequence IS NULL OR sequence BETWEEN 1 AND 9007199254740991),
        state TEXT NOT NULL CHECK (json_valid(state) AND json_type(state) = 'object'),
        FOREIGN KEY (node, log) REFERENCES node_log (node, log)
      ) STRICT;

      INSERT INTO node_state (node, log, sequence, state)
      SELECT current.node, current.log, NULL, '{}'
      FROM node_log AS current
      WHERE current.heard = (SELECT MAX(heard) FROM node_log WHERE node = current.node);
    `,
  },
];

/** The number of the newest migration of the Hub's own list. */
export const latestMigration = migrations.length;
