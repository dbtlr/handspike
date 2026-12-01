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

const instantForm = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Refuses a time that is not in `toISOString` form with years 0000 to 9999, the form the tables'
// CHECKs hold, so a mistake surfaces here as a sentence, not as a constraint failure.
function assertInstant(name: string, value: string): void {
  const time = Date.parse(value);
  if (!instantForm.test(value) || Number.isNaN(time) || new Date(time).toISOString() !== value) {
    throw new RangeError(
      `${name} must be an ISO 8601 instant in UTC with milliseconds, such as 2026-11-30T23:55:34.434Z, not ${JSON.stringify(value)}.`,
    );
  }
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Writes a value as JSON with every object's keys sorted, so two values that are equal as JSON
// write the same text whatever order their keys were built in. Throws `TypeError` on what JSON
// cannot carry exactly, which `JSON.stringify` would drop, change, or turn into null.
function canonicalJson(value: unknown, path = 'value'): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) {
      throw new TypeError(`${path} is ${String(value)}, which JSON cannot carry exactly.`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) {
        throw new TypeError(`${path}[${index}] is a hole, which JSON cannot carry exactly.`);
      }
      items.push(canonicalJson(value[index], `${path}[${index}]`));
    }
    return `[${items.join(',')}]`;
  }
  if (typeof value === 'object' && isPlainObject(value)) {
    const members = Object.keys(value)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], `${path}.${key}`)}`);
    return `{${members.join(',')}}`;
  }
  throw new TypeError(`${path} is ${describeKind(value)}, which JSON cannot carry exactly.`);
}

function describeKind(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    return `an instance of ${value.constructor.name}`;
  }
  return typeof value === 'undefined' ? 'undefined' : `a ${typeof value}`;
}

// Reads text this module wrote, which is JSON it checked, so the result is a `JsonValue`.
function readJson(text: string): JsonValue {
  const value: JsonValue = JSON.parse(text);
  return value;
}

function isJsonObject(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJsonObject(text: string): Readonly<Record<string, JsonValue>> {
  const value = readJson(text);
  if (!isJsonObject(value)) {
    throw new TypeError('A Node state in the database is not a JSON object.');
  }
  return value;
}

type NodeStateRow = { node: string; state: string; observed_at: string; recorded_at: string };

export function nodeStateStore(database: Database): NodeStateStore {
  const find = database.query<NodeStateRow, [string]>('SELECT * FROM node_state WHERE node = ?');
  const insert = database.query(
    'INSERT INTO node_state (node, state, observed_at, recorded_at) VALUES (?, ?, ?, ?)',
  );
  const update = database.query(
    'UPDATE node_state SET state = ?, observed_at = ?, recorded_at = ? WHERE node = ?',
  );

  const write = database.transaction(
    (report: NodeState, stateText: string, recordedAt: string): PutOutcome => {
      const held = find.get(report.node);
      if (held === null) {
        insert.run(report.node, stateText, report.observedAt, recordedAt);
        return 'recorded';
      }
      if (report.observedAt > held.observed_at) {
        update.run(stateText, report.observedAt, recordedAt, report.node);
        return 'recorded';
      }
      const same =
        report.observedAt === held.observed_at && canonicalJson(readJson(held.state)) === stateText;
      return same ? 'already-recorded' : 'stale';
    },
  );

  return {
    get: (node) => {
      const row = find.get(node);
      if (row === null) {
        return undefined;
      }
      return {
        node: row.node,
        observedAt: row.observed_at,
        recordedAt: row.recorded_at,
        state: readJsonObject(row.state),
      };
    },
    put: (report, recordedAt) => {
      assertInstant('observedAt', report.observedAt);
      assertInstant('recordedAt', recordedAt);
      const stateText = canonicalJson(report.state, 'state');
      if (Date.parse(report.observedAt) - Date.parse(recordedAt) > allowedClockSkew) {
        throw new ObservedInFutureError(report.node, report.observedAt, recordedAt);
      }
      return write.immediate(report, stateText, recordedAt);
    },
  };
}

type StateShiftRow = {
  node: string;
  log: string;
  sequence: number;
  occurred_at: string;
  recorded_at: string;
  kind: string;
  payload: string;
};

export function stateShiftLog(database: Database): StateShiftLog {
  const find = database.query<StateShiftRow, [string, string, number]>(
    'SELECT * FROM state_shift WHERE node = ? AND log = ? AND sequence = ?',
  );
  const insert = database.query(
    `INSERT INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival)
     VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(arrival), 0) + 1 FROM state_shift))`,
  );
  const listNode = database.query<StateShiftRow, [string, string]>(
    `SELECT s.* FROM state_shift AS s
     JOIN (SELECT log, MIN(arrival) AS first FROM state_shift WHERE node = ? GROUP BY log) AS heard
       ON heard.log = s.log
     WHERE s.node = ?
     ORDER BY heard.first, s.sequence`,
  );

  const write = database.transaction(
    (shift: StateShift, payloadText: string, recordedAt: string): AppendOutcome => {
      const held = find.get(shift.node, shift.log, shift.sequence);
      if (held === null) {
        insert.run(
          shift.node,
          shift.log,
          shift.sequence,
          shift.occurredAt,
          recordedAt,
          shift.kind,
          payloadText,
        );
        return 'recorded';
      }
      const same =
        held.occurred_at === shift.occurredAt &&
        held.kind === shift.kind &&
        canonicalJson(readJson(held.payload)) === payloadText;
      if (!same) {
        throw new StateShiftConflictError(shift.node, shift.log, shift.sequence);
      }
      return 'already-recorded';
    },
  );

  return {
    append: (shift, recordedAt) => {
      assertInstant('occurredAt', shift.occurredAt);
      assertInstant('recordedAt', recordedAt);
      if (!Number.isSafeInteger(shift.sequence) || shift.sequence < 1) {
        throw new RangeError(`sequence must be a safe integer from 1, not ${shift.sequence}.`);
      }
      return write.immediate(shift, canonicalJson(shift.payload, 'payload'), recordedAt);
    },
    list: (node) =>
      listNode.all(node, node).map((row) => ({
        kind: row.kind,
        log: row.log,
        node: row.node,
        occurredAt: row.occurred_at,
        payload: readJson(row.payload),
        recordedAt: row.recorded_at,
        sequence: row.sequence,
      })),
  };
}
