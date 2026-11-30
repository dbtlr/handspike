// The Hub database's migrations, in order. Each is applied once, in a transaction that also sets
// SQLite's `user_version` to its number, so the database records the last migration applied and
// applying them again changes nothing. A migration is never edited once released: a change to the
// schema is a new migration with the next number.

export type Migration = {
  /** One more than the migration before it, starting at 1. */
  readonly number: number;
  /** What the migration does, in a few words. */
  readonly name: string;
  readonly sql: string;
};

export const migrations: readonly Migration[] = [
  {
    name: 'Node state and the state-shift log',
    number: 1,
    // Node state (ADR-0003): the current observed state of each Node, one row per Node, written
    // over by each report. `state` is a JSON document in the form capture records.
    //
    // The state-shift log (ADR-0003): an append-only record of every change to each Node's state.
    // The Agent keeps its own log and replays it to the Hub, so the same entry can arrive more
    // than once. An entry is identified by the Node, the identity of the Agent's log, and the
    // entry's sequence number in that log. The log's identity is fresh whenever an Agent starts a
    // new log, such as after moving aside local state it cannot read (ADR-0040), because its
    // sequence numbers then start again. Triggers refuse every update and delete.
    //
    // Times are ISO 8601 instants in UTC, such as 2026-11-30T23:55:34.434Z.
    sql: `
      CREATE TABLE node_state (
        node TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (json_valid(state)),
        reported_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE state_shift (
        node TEXT NOT NULL,
        log TEXT NOT NULL,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        occurred_at TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL CHECK (json_valid(payload)),
        PRIMARY KEY (node, log, sequence)
      ) STRICT;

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
