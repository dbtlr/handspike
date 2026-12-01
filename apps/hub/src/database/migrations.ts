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
];

/** The number of the newest migration of the Hub's own list. */
export const latestMigration = migrations.length;
