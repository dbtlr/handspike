import type { Database } from 'bun:sqlite';

import { EX_DATAERR, FatalError } from '@loomcli/core';

// The Hub's stores over its database (ADR-0003). Reports, which fill them, are later work; these
// are the reads and writes that work builds on. Every time is an ISO 8601 instant in UTC with
// milliseconds, the form `Date.prototype.toISOString` writes; a store refuses any other.

/**
 * A value JSON can carry exactly. The type cannot exclude `NaN` or the infinities, so a store
 * throws `TypeError` on a non-finite number rather than writing it as null, and refuses
 * `undefined`, functions, and class instances the same way.
 */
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

export type PutOutcome = 'recorded' | 'already-recorded' | 'stale';

/** How far ahead of the Hub's clock, in milliseconds, an Agent's observed time may be. */
export const allowedClockSkew = 5 * 60 * 1000;

/** The current observed state of each Node, one record per Node. */
export type NodeStateStore = {
  /**
   * Records a Node's state when it was observed after the state recorded for it, or none is
   * recorded. A state observed at the recorded instant changes nothing: it is `already-recorded`
   * when it equals the recorded state as a JSON value, whatever the order of an object's keys, as
   * a retried report does, and `stale` otherwise, since
   * nothing says which of two states observed in one millisecond is newer. A state observed
   * earlier is `stale` and changes nothing.
   *
   * A state observed more than `allowedClockSkew` milliseconds after `recordedAt` throws
   * `ObservedInFutureError` and changes nothing, so an Agent whose clock runs ahead cannot record
   * a time that would leave every later report `stale`.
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
   * so a replay that arrives out of order still lists in the order the Agent recorded it. The
   * order the Hub heard things in is an arrival number the store assigns, not a time, so a Hub
   * clock that steps back cannot change it.
   */
  list: (node: string) => readonly RecordedStateShift[];
};

/** A state observed later than the Hub's clock allows; see `allowedClockSkew`. */
export class ObservedInFutureError extends FatalError {
  static override readonly code = 'observed-in-future';
  static override readonly exitCode = EX_DATAERR;

  constructor(node: string, observedAt: string, recordedAt: string) {
    super(
      `${node} reported a state observed at ${observedAt}, more than five minutes after the Hub's time ${recordedAt}. Correct the clock of the Node or the Hub.`,
    );
    this.name = 'ObservedInFutureError';
  }
}

/** A different entry under a key the state-shift log already holds. */
export class StateShiftConflictError extends FatalError {
  static override readonly code = 'state-shift-conflict';
  static override readonly exitCode = EX_DATAERR;

  constructor(node: string, log: string, sequence: number) {
    super(
      `${node} sent a different entry for sequence ${sequence} of log ${log}, which the Hub already holds.`,
    );
    this.name = 'StateShiftConflictError';
  }
}

export function nodeStateStore(database: Database): NodeStateStore {
  throw new Error(`not implemented: ${database.filename}`);
}

export function stateShiftLog(database: Database): StateShiftLog {
  throw new Error(`not implemented: ${database.filename}`);
}
