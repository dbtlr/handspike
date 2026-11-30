import type { Database } from 'bun:sqlite';

// The Hub's stores over its database (ADR-0003). Reports, which fill them, are later work; these
// are the reads and writes that work builds on.

/** The last state a Node reported, as capture records it. */
export type NodeState = {
  readonly node: string;
  readonly state: unknown;
  /** ISO 8601 instant in UTC. */
  readonly reportedAt: string;
};

/** The current observed state of each Node, one record per Node. */
export type NodeStateStore = {
  /** Records a Node's state, replacing what was recorded for it before. */
  put: (state: NodeState) => void;
  get: (node: string) => NodeState | undefined;
};

/** One change to a Node's state, as the Agent recorded it in its local log. */
export type StateShift = {
  readonly node: string;
  /** The identity of the Agent's log the entry came from. */
  readonly log: string;
  /** The entry's number in that log, from 1. */
  readonly sequence: number;
  /** ISO 8601 instant in UTC at which the Agent recorded the change. */
  readonly occurredAt: string;
  readonly kind: string;
  readonly payload: unknown;
};

/** A recorded entry, with the instant the Hub recorded it. */
export type RecordedStateShift = {
  readonly recordedAt: string;
} & StateShift;

export type AppendOutcome = 'recorded' | 'already-recorded';

/** The append-only state-shift log of every Node. */
export type StateShiftLog = {
  /**
   * Appends an entry. An entry already recorded under the same Node, log, and sequence, with the
   * same occurred time, kind, and payload, is `already-recorded` and changes nothing, so replaying
   * an Agent's log is safe. A different entry under the same key throws `StateShiftConflictError`
   * and changes nothing.
   */
  append: (shift: StateShift, recordedAt: string) => AppendOutcome;
  /** A Node's entries, ordered by recorded time, then log, then sequence. */
  list: (node: string) => readonly RecordedStateShift[];
};

export function nodeStateStore(database: Database): NodeStateStore {
  throw new Error(`not implemented: ${database.filename}`);
}

export function stateShiftLog(database: Database): StateShiftLog {
  throw new Error(`not implemented: ${database.filename}`);
}
