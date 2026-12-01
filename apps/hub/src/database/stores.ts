import type { Database } from 'bun:sqlite';

// The Hub's stores over its database (ADR-0003). Reports, which fill them, are later work; these
// are the reads and writes that work builds on. Every time is an ISO 8601 instant in UTC with
// milliseconds, the form `Date.prototype.toISOString` writes; a store refuses any other.

/** A value JSON can carry exactly: no `undefined`, functions, `NaN`, or class instances. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** The state a Node reported, as capture records it. */
export type NodeState = {
  readonly node: string;
  readonly state: Readonly<Record<string, JsonValue>>;
  /** When the Agent observed the state. */
  readonly observedAt: string;
};

export type PutOutcome = 'recorded' | 'stale';

/** The current observed state of each Node, one record per Node. */
export type NodeStateStore = {
  /**
   * Records a Node's state unless the state recorded for it was observed later, in which case it
   * is `stale` and changes nothing. A state observed at the same instant replaces the old one, so
   * a retried report is recorded again rather than refused.
   */
  put: (state: NodeState, recordedAt: string) => PutOutcome;
  get: (node: string) => (NodeState & { readonly recordedAt: string }) | undefined;
};

/** One change to a Node's state, as the Agent recorded it in its local log. */
export type StateShift = {
  readonly node: string;
  /** The identity of the Agent's log the entry came from. */
  readonly log: string;
  /** The entry's number in that log, a safe integer from 1. */
  readonly sequence: number;
  /** When the Agent recorded the change. */
  readonly occurredAt: string;
  readonly kind: string;
  readonly payload: JsonValue;
};

/** A recorded entry, with the instant the Hub first recorded it. */
export type RecordedStateShift = StateShift & { readonly recordedAt: string };

export type AppendOutcome = 'recorded' | 'already-recorded';

/** The append-only state-shift log of every Node. */
export type StateShiftLog = {
  /**
   * Appends an entry. An entry already held under the same Node, log, and sequence with the same
   * occurred instant, kind, and payload is `already-recorded` and changes nothing, its first
   * recorded time included, so replaying an Agent's log is safe. Payloads are the same when
   * their JSON values are equal, whatever the order of an object's keys.
   *
   * A different entry under a held key throws `StateShiftConflictError` and changes nothing. It
   * means one log identity was used for two histories, such as by an Agent restored from a
   * snapshot. How the Agent and the Hub recover from it, by a new log identity and a recorded gap
   * in the Node's history, is part of the report protocol, not of this store.
   */
  append: (shift: StateShift, recordedAt: string) => AppendOutcome;
  /**
   * A Node's entries in the order the Hub first heard of each log, then by sequence within a log,
   * so a replay that arrives out of order still lists in the order the Agent recorded it.
   */
  list: (node: string) => readonly RecordedStateShift[];
};

export function nodeStateStore(database: Database): NodeStateStore {
  throw new Error(`not implemented: ${database.filename}`);
}

export function stateShiftLog(database: Database): StateShiftLog {
  throw new Error(`not implemented: ${database.filename}`);
}
