import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema, runIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';

import { networkBlock } from './network-hold.js';
import type { OperationStatus } from './runs.js';
import { readJson } from './stores.js';

// The Hub's record of each run it carries out itself over SSH, such as adoption (ADR-0044's
// section on such runs; tables `hub_run` and `hub_run_operation` of migration 5). The Hub decides
// every status itself, at its own time, in `toISOString` form: an operation is recorded as working
// before it starts and as completed, failed, or skipped once it is decided.

/** The login an operation's executor goes through. */
export type HubLogin = 'bootstrap' | 'hub';

/** One operation of a run the Hub carries out, without its inputs, which can carry secret values. */
export type HubOperation = {
  readonly operation: string;
  readonly formula: string;
  readonly formulaVersion: number;
  readonly requires: readonly string[];
  readonly attended: boolean;
  readonly barrier: boolean;
  readonly login: HubLogin;
  /** The account the operation's executor acts as, `root` for root. */
  readonly account: string;
};

export type HubRecordedOperation = HubOperation & {
  readonly status: OperationStatus;
  /** The detail of the status the operation ended in, or `undefined` while it has not ended. */
  readonly detail: string | undefined;
  /** A declared action that was working when the Hub stopped carrying out its run. */
  readonly outcomeUnknown: boolean;
  readonly statusAt: string;
};

export type HubRunRecord = {
  readonly run: RunIdentity;
  readonly node: NodeIdentity;
  readonly recordedAt: string;
  /** When every operation was decided, `undefined` while the run is not ended. */
  readonly endedAt: string | undefined;
  /** The operations, in the run's order. */
  readonly operations: readonly HubRecordedOperation[];
};

/** How an operation ended. */
export type HubOperationEnd = 'completed' | 'failed' | 'skipped';

export type HubRunStore = {
  /** Records `run` on `node` with every operation pending, before any connection is opened. */
  record: (
    node: NodeIdentity,
    run: RunIdentity,
    operations: readonly HubOperation[],
    at: string,
  ) => void;
  /** Records that an operation is working, before it starts. */
  working: (run: RunIdentity, operation: string, at: string) => void;
  /** Records how an operation ended, with its redacted detail. */
  decided: (
    run: RunIdentity,
    operation: string,
    status: HubOperationEnd,
    detail: string,
    at: string,
  ) => void;
  /** Ends the run's record. Throws while an operation is undecided. */
  end: (run: RunIdentity, at: string) => void;
  /**
   * Ends every run on `node` that the Hub stopped carrying out without ending its record: an
   * operation that was working is failed, naming that the Hub stopped, and every other undecided
   * one is skipped. No operation is marked as a declared action yet, so the one that was working
   * has its outcome recorded as unknown, as a pushed run's does.
   * Returns the runs it ended, oldest first.
   */
  endStopped: (node: NodeIdentity, at: string) => readonly RunIdentity[];
  get: (run: RunIdentity) => HubRunRecord | undefined;
  /** A Node's runs, in the order the Hub recorded them. */
  list: (node: NodeIdentity) => readonly HubRunRecord[];
};

type RunRow = {
  identity: string;
  node: string;
  recorded_at: string;
  ended_at: string | null;
};

type OperationRow = {
  operation: string;
  formula: string;
  formula_version: number;
  requires: string;
  attended: number;
  barrier: number;
  login: HubLogin;
  account: string;
  status: OperationStatus;
  detail: string | null;
  outcome_unknown: number;
  status_at: string;
};

const stoppedWorkingDetail =
  'The Hub stopped while it was working on this operation, so how far it got is not known; adopting the machine again checks it.';
const stoppedSkippedDetail = 'The Hub stopped carrying out this run before this operation started.';

// Throws unless a write changed exactly one row: the record was not in the state the call expects.
function changedOne(changes: number, what: string): void {
  if (changes !== 1) {
    throw new Error(`The Hub's run record did not change: ${what}.`);
  }
}

// The operations an operation requires, as the record keeps them: a JSON array of strings.
function readRequires(text: string): string[] {
  const requires = readJson(text);
  if (!Array.isArray(requires) || !requires.every((each) => typeof each === 'string')) {
    throw new Error(`A Hub run operation's requirements are not a list of identities: ${text}`);
  }
  return requires;
}

/** The store of the runs the Hub carries out itself, over the Hub's database. */
export function hubRunStore(database: Database): HubRunStore {
  const insertRun = database.query(
    `INSERT INTO hub_run (identity, node, recorded_at, recorded)
     VALUES (?, ?, ?, (SELECT COALESCE(MAX(recorded), 0) + 1 FROM hub_run))`,
  );
  const insertOperation = database.query(
    `INSERT INTO hub_run_operation (run, position, operation, formula, formula_version, requires,
       attended, barrier, login, account, status, status_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
  );
  const markWorking = database.query(
    `UPDATE hub_run_operation SET status = 'working', status_at = ?
     WHERE run = ? AND operation = ? AND status = 'pending'`,
  );
  const markDecided = database.query(
    `UPDATE hub_run_operation SET status = ?, detail = ?, status_at = ?
     WHERE run = ? AND operation = ? AND status IN ('pending', 'working')`,
  );
  const undecided = database.query<{ count: number }, [string]>(
    `SELECT COUNT(*) AS count FROM hub_run_operation
     WHERE run = ? AND status IN ('pending', 'working')`,
  );
  const markEnded = database.query(
    'UPDATE hub_run SET ended_at = ? WHERE identity = ? AND ended_at IS NULL',
  );
  const failWorking = database.query(
    `UPDATE hub_run_operation SET status = 'failed', detail = ?, outcome_unknown = 1, status_at = ?
     WHERE run = ? AND status = 'working'`,
  );
  const skipPending = database.query(
    `UPDATE hub_run_operation SET status = 'skipped', detail = ?, status_at = ?
     WHERE run = ? AND status = 'pending'`,
  );
  const unended = database.query<{ identity: string }, [string]>(
    'SELECT identity FROM hub_run WHERE node = ? AND ended_at IS NULL ORDER BY recorded',
  );
  const findRun = database.query<RunRow, [string]>(
    'SELECT identity, node, recorded_at, ended_at FROM hub_run WHERE identity = ?',
  );
  const runsOf = database.query<RunRow, [string]>(
    'SELECT identity, node, recorded_at, ended_at FROM hub_run WHERE node = ? ORDER BY recorded',
  );
  const operationsOf = database.query<OperationRow, [string]>(
    'SELECT * FROM hub_run_operation WHERE run = ? ORDER BY position',
  );

  const read = (row: RunRow): HubRunRecord => ({
    endedAt: row.ended_at ?? undefined,
    node: nodeIdentitySchema.parse(row.node),
    operations: operationsOf.all(row.identity).map((operation) => ({
      account: operation.account,
      attended: operation.attended === 1,
      barrier: operation.barrier === 1,
      detail: operation.detail ?? undefined,
      formula: operation.formula,
      formulaVersion: operation.formula_version,
      login: operation.login,
      operation: operation.operation,
      outcomeUnknown: operation.outcome_unknown === 1,
      requires: readRequires(operation.requires),
      status: operation.status,
      statusAt: operation.status_at,
    })),
    recordedAt: row.recorded_at,
    run: runIdentitySchema.parse(row.identity),
  });

  return {
    decided: (run, operation, status, detail, at) => {
      assertInstant('at', at);
      changedOne(
        markDecided.run(status, detail, at, run, operation).changes,
        `${operation} of ${run} is not undecided`,
      );
    },
    end: (run, at) => {
      assertInstant('at', at);
      database
        .transaction(() => {
          if ((undecided.get(run)?.count ?? 0) > 0) {
            throw new Error(`The run ${run} still has an undecided operation.`);
          }
          changedOne(markEnded.run(at, run).changes, `${run} is not an unended run`);
        })
        .immediate();
    },
    endStopped: (node, at) => {
      assertInstant('at', at);
      return database
        .transaction(() => {
          const ended: RunIdentity[] = [];
          for (const { identity } of unended.all(node)) {
            failWorking.run(stoppedWorkingDetail, at, identity);
            skipPending.run(stoppedSkippedDetail, at, identity);
            markEnded.run(at, identity);
            ended.push(runIdentitySchema.parse(identity));
          }
          return ended;
        })
        .immediate();
    },
    get: (run) => {
      const row = findRun.get(run);
      return row === null ? undefined : read(row);
    },
    list: (node) => runsOf.all(node).map(read),
    record: (node, run, operations, at) => {
      assertInstant('at', at);
      database
        .transaction(() => {
          const blocked = networkBlock(database, node);
          if (blocked) {
            throw new Error(blocked);
          }
          insertRun.run(run, node, at);
          operations.forEach((each, position) => {
            insertOperation.run(
              run,
              position,
              each.operation,
              each.formula,
              each.formulaVersion,
              JSON.stringify(each.requires),
              each.attended ? 1 : 0,
              each.barrier ? 1 : 0,
              each.login,
              each.account,
              at,
            );
          });
        })
        .immediate();
    },
    working: (run, operation, at) => {
      assertInstant('at', at);
      changedOne(
        markWorking.run(at, run, operation).changes,
        `${operation} of ${run} is not pending`,
      );
    },
  };
}
