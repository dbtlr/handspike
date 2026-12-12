import type { Database } from 'bun:sqlite';

import type { DriftOutcome, DriftReason } from '@handspike/api/drift.js';
import { attemptIdentitySchema, instanceIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { heldFormulaSchema, logOriginSchema } from '@handspike/api/report.js';
import type { LogOrigin, Report } from '@handspike/api/report.js';
import { semanticVersionSchema } from '@handspike/api/version.js';

// The Hub's reads of what reports recorded (ADR-0003, ADR-0043): each Node's state, its history of
// state-shift entries and the gaps between its logs, and the facts of its last report. Only
// `./reports.ts` writes them, one report at a time. Every time is an ISO 8601 instant in UTC with
// milliseconds, the form `Date.prototype.toISOString` writes.

/** A Node's state: its current log folded in sequence order. */
export type NodeState = {
  readonly node: NodeIdentity;
  /** The Node's current log, the last new log identity the Hub recorded for it. */
  readonly log: string;
  /** The last sequence of `log` folded in, or `undefined` while none is. */
  readonly sequence: number | undefined;
  /** Each capture source's latest `observed` payload, keyed by the source. */
  readonly state: Readonly<Record<string, JsonValue>>;
};

export type NodeStateStore = {
  /** The Node's state, or `undefined` for a Node that has never reported. */
  get: (node: NodeIdentity) => NodeState | undefined;
};

/** One entry of a Node's history, as the Hub recorded it. */
export type RecordedStateShift = {
  readonly node: NodeIdentity;
  /** The identity of the Agent's log the entry came from. */
  readonly log: string;
  /** The entry's number in that log, a safe integer from 1. */
  readonly sequence: number;
  /** When the Agent recorded the entry, by its own clock: the Agent's account. */
  readonly occurredAt: string;
  /** When the Hub recorded the entry, which is when the Node's history says it was learned. */
  readonly recordedAt: string;
  readonly kind: string;
  readonly payload: JsonValue;
  /** The entry's chained digest, `undefined` for an entry recorded before digests existed. */
  readonly digest: string | undefined;
};

export type StateShiftLog = {
  /**
   * A Node's history: its logs in the order the Hub first heard each one, and each log's entries
   * by sequence. The order is never a time, so neither clock can change it.
   */
  list: (node: NodeIdentity) => readonly RecordedStateShift[];
};

/** A break in a Node's history, where the Agent started a new log (ADR-0043). */
export type Gap = {
  readonly node: NodeIdentity;
  /** When the Hub heard the new log. */
  readonly heardAt: string;
  /** The log before the new one, and the last sequence the Hub holds from it, if any. */
  readonly previous: { readonly log: string; readonly sequence: number | undefined };
  /** The new log's identity. */
  readonly log: string;
  /** When the Agent created the new log, by its own clock. */
  readonly createdAt: string;
  /** Why the Agent started the new log from nothing. */
  readonly origin: LogOrigin;
};

export type GapLog = {
  /** A Node's gaps, in the order the Hub heard the logs that made them. */
  list: (node: NodeIdentity) => readonly Gap[];
};

/** The facts of a Node's last report that the Hub keeps (ADR-0043). */
export type LastReport = Pick<
  Report,
  'completedAttempts' | 'formulas' | 'instance' | 'intervalSeconds' | 'versions'
> & {
  readonly node: NodeIdentity;
  /** When the Hub heard the report. */
  readonly heardAt: string;
  /**
   * The last report problem, such as a clock running ahead, or `undefined` for none. A report with
   * entries sets it; one without leaves it as it was.
   */
  readonly problem: string | undefined;
  /** The Node's home folder as the last report named it, or `undefined` when it named none. */
  readonly home: string | undefined;
  /** The Node's platform as the last report named it, or `undefined` when it named none. */
  readonly platform: string | undefined;
};

export type LastReports = {
  /** The Node's last report, or `undefined` for a Node that has never reported. */
  get: (node: NodeIdentity) => LastReport | undefined;
};

/** Reads text this module's writers wrote, which is JSON they checked, so it is a `JsonValue`. */
export function readJson(text: string): JsonValue {
  const value: JsonValue = JSON.parse(text);
  return value;
}

function isJsonObject(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Reads a JSON object this module's writers wrote; throws `TypeError` for anything else. */
export function readJsonObject(text: string): Readonly<Record<string, JsonValue>> {
  const value = readJson(text);
  if (!isJsonObject(value)) {
    throw new TypeError('A JSON object in the database is not an object.');
  }
  return value;
}

type NodeStateRow = { log: string; sequence: number | null; state: string };

export function nodeStateStore(database: Database): NodeStateStore {
  const find = database.query<NodeStateRow, [string]>(
    'SELECT log, sequence, state FROM node_state WHERE node = ?',
  );
  return {
    get: (node) => {
      const row = find.get(node);
      return row === null
        ? undefined
        : {
            log: row.log,
            node,
            sequence: row.sequence ?? undefined,
            state: readJsonObject(row.state),
          };
    },
  };
}

type StateShiftRow = {
  log: string;
  sequence: number;
  occurred_at: string;
  recorded_at: string;
  kind: string;
  payload: string;
  digest: string | null;
};

export function stateShiftLog(database: Database): StateShiftLog {
  const listNode = database.query<StateShiftRow, [string]>(
    `SELECT s.* FROM state_shift AS s
     JOIN node_log AS l ON l.node = s.node AND l.log = s.log
     WHERE s.node = ?
     ORDER BY l.heard, s.sequence`,
  );
  return {
    list: (node) =>
      listNode.all(node).map((row) => ({
        digest: row.digest ?? undefined,
        kind: row.kind,
        log: row.log,
        node,
        occurredAt: row.occurred_at,
        payload: readJson(row.payload),
        recordedAt: row.recorded_at,
        sequence: row.sequence,
      })),
  };
}

type GapRow = {
  heard_at: string;
  previous_log: string;
  previous_sequence: number | null;
  log: string;
  created_at: string;
  origin: string;
};

export function gapLog(database: Database): GapLog {
  const listNode = database.query<GapRow, [string]>(
    `SELECT g.* FROM gap AS g
     JOIN node_log AS l ON l.node = g.node AND l.log = g.log
     WHERE g.node = ?
     ORDER BY l.heard`,
  );
  return {
    list: (node) =>
      listNode.all(node).map((row) => ({
        createdAt: row.created_at,
        heardAt: row.heard_at,
        log: row.log,
        node,
        origin: logOriginSchema.parse(readJson(row.origin)),
        previous: { log: row.previous_log, sequence: row.previous_sequence ?? undefined },
      })),
  };
}

type LastReportRow = {
  heard_at: string;
  instance: string;
  agent_version: string;
  cli_version: string | null;
  interval_seconds: number;
  formulas: string;
  completed_attempts: string;
  problem: string | null;
  home: string | null;
  platform: string | null;
};

export function lastReports(database: Database): LastReports {
  const find = database.query<LastReportRow, [string]>('SELECT * FROM node_report WHERE node = ?');
  return {
    get: (node) => {
      const row = find.get(node);
      if (row === null) {
        return undefined;
      }
      const agent = semanticVersionSchema.parse(row.agent_version);
      return {
        completedAttempts: attemptIdentitySchema.array().parse(readJson(row.completed_attempts)),
        formulas: heldFormulaSchema.array().parse(readJson(row.formulas)),
        heardAt: row.heard_at,
        home: row.home ?? undefined,
        instance: instanceIdentitySchema.parse(row.instance),
        intervalSeconds: row.interval_seconds,
        node,
        platform: row.platform ?? undefined,
        problem: row.problem ?? undefined,
        versions:
          row.cli_version === null
            ? { agent }
            : { agent, cli: semanticVersionSchema.parse(row.cli_version) },
      };
    },
  };
}

/** One thing of a Node's drift as the Hub holds it: the Agent's account and the Hub's time. */
export type HeldDriftThing = {
  readonly thing: string;
  readonly formula: string;
  readonly formulaVersion: number;
  readonly outcome: DriftOutcome;
  /** Why it could not be checked, when the Agent said, as the Hub acts on it (ADR-0040). */
  readonly reason?: DriftReason | undefined;
  readonly detail: string;
  /** When the Agent first saw the thing with this outcome, by its own clock. */
  readonly since: string;
  /** When the Hub first heard the thing with this outcome. */
  readonly heardAt: string;
};

/** A thing whose formula was retired, as the Hub holds it (ADR-0032): lost coverage, not drift. */
export type HeldRetiredThing = {
  readonly thing: string;
  readonly formula: string;
  readonly formulaVersion: number;
  /** When the Agent found the thing's formula retired, by its own clock. */
  readonly since: string;
  /** When the Hub first heard of the thing as retired. */
  readonly heardAt: string;
};

/** A Node's latest drift snapshot (ADR-0043). */
export type HeldDrift = {
  /** When the Hub received the snapshot. */
  readonly heardAt: string;
  /** When the Agent re-checked, by its own clock. */
  readonly checkedAt: string;
  readonly omitted: number;
  /**
   * The things the Agent stopped checking because their formula was retired, ordered by `thing`,
   * with how many more it keeps; absent when the snapshot came from an Agent that names none.
   */
  readonly retired?: {
    readonly omitted: number;
    readonly things: readonly HeldRetiredThing[];
  };
  /** The things that do not hold, ordered by `thing`. */
  readonly things: readonly HeldDriftThing[];
};

export type DriftStore = {
  /** The Node's latest drift snapshot, or `undefined` for a Node whose Agent never re-checked. */
  get: (node: NodeIdentity) => HeldDrift | undefined;
};

type DriftRow = {
  heard_at: string;
  checked_at: string;
  omitted: number;
  retired_omitted: number | null;
};
type RetiredThingRow = {
  thing: string;
  formula: string;
  formula_version: number;
  since: string;
  heard_at: string;
};
type DriftThingRow = {
  thing: string;
  formula: string;
  formula_version: number;
  outcome: DriftOutcome;
  reason: DriftReason | null;
  detail: string;
  since: string;
  heard_at: string;
};

export function driftStore(database: Database): DriftStore {
  const find = database.query<DriftRow, [string]>(
    'SELECT heard_at, checked_at, omitted, retired_omitted FROM node_drift WHERE node = ?',
  );
  const retired = database.query<RetiredThingRow, [string]>(
    `SELECT thing, formula, formula_version, since, heard_at
     FROM node_retired_thing WHERE node = ? ORDER BY thing`,
  );
  const things = database.query<DriftThingRow, [string]>(
    `SELECT thing, formula, formula_version, outcome, reason, detail, since, heard_at
     FROM node_drift_thing WHERE node = ? ORDER BY thing`,
  );
  return {
    get: (node) => {
      const row = find.get(node);
      return row === null
        ? undefined
        : {
            checkedAt: row.checked_at,
            heardAt: row.heard_at,
            omitted: row.omitted,
            ...(row.retired_omitted === null
              ? {}
              : {
                  retired: {
                    omitted: row.retired_omitted,
                    things: retired.all(node).map((each) => ({
                      formula: each.formula,
                      formulaVersion: each.formula_version,
                      heardAt: each.heard_at,
                      since: each.since,
                      thing: each.thing,
                    })),
                  },
                }),
            things: things.all(node).map((each) => ({
              detail: each.detail,
              formula: each.formula,
              formulaVersion: each.formula_version,
              heardAt: each.heard_at,
              outcome: each.outcome,
              reason: each.reason ?? undefined,
              since: each.since,
              thing: each.thing,
            })),
          };
    },
  };
}
