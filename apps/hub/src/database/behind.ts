import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema, runIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { z } from 'zod';

import { needRaise, recordRaising } from '../store/state.js';
import { runStore } from './runs.js';

// The Hub's record of the Nodes that are behind: a Node with planned changes that are
// not known to have completed. A Node is behind from before any run of an apply is recorded until
// a plan that started after the last mark finds nothing left to do, with no run in progress.

/** Why a Node is behind. */
export type BehindReason =
  | 'applying'
  | 'unreached'
  | 'run-in-progress'
  | 'unanswered-run'
  | 'not-at-hub-version'
  | 'held'
  | 'incomplete';

export type BehindRecord = {
  readonly needsSudo?: boolean;
  readonly node: NodeIdentity;
  readonly reason: BehindReason;
  /** One sentence for the operator. */
  readonly detail: string;
  /** The run the reason is about, when there is one. */
  readonly run: RunIdentity | undefined;
  /** When the Node first fell behind, kept across marks until it is cleared. */
  readonly since: string;
  /** When the latest mark was made. */
  readonly recordedAt: string;
};

export type BehindStore = {
  /**
   * Marks `node` behind at `at`: it keeps `since`, and moves `recordedAt` forward, never back. A mark
   * that owes the Node work it was not owed before raises the trust count.
   */
  mark: (
    node: NodeIdentity,
    reason: BehindReason,
    detail: string,
    run: RunIdentity | undefined,
    at: string,
    needsSudo?: boolean,
    work?: AppliedWork,
  ) => void;
  /**
   * Ends the mark of `node` after a plan that started at `plannedAt` found nothing left to do, in
   * one transaction, and raises the trust count: catch-up from a copy with the mark could send the
   * Node an edit no one applied. Keeps it when it was marked at or after `plannedAt`, or when a run
   * of the Node is in progress.
   */
  clear: (node: NodeIdentity, plannedAt: string) => 'cleared' | 'kept';
  /**
   * Ends every mark, as a confirmed restore does, or the one of `node`, as the end of its pairing
   * does, and names the Nodes that had one.
   */
  forget: (node?: NodeIdentity) => readonly NodeIdentity[];
  get: (node: NodeIdentity) => BehindRecord | undefined;
  /**
   * The ids of the operations an apply still owes `node`, removals among them. None for a Node that is
   * not behind, or whose mark did not record what it owes.
   */
  owed: (node: NodeIdentity) => readonly string[];
  /** Whether an apply owes `node` one of `staged`, the operations that wait for a stage now. */
  owes: (node: NodeIdentity, staged: readonly string[]) => boolean;
};

/**
 * The ids of a plan's operations when an apply marks its Node: those the apply owes, and those that
 * wait for a stage of a procedure, which it does not. A mark without them, as for a stage the Node
 * missed, owes nothing of its own and leaves what an earlier apply owes.
 */
export type AppliedWork = { readonly owed: readonly string[]; readonly staged: readonly string[] };

type BehindRow = {
  needs_sudo: number;
  node: string;
  reason: BehindReason;
  detail: string;
  run: string | null;
  since: string;
  recorded_at: string;
  owed: string | null;
};

const operationIds = z.array(z.string());

// Work an earlier apply owes stays owed when a stage has come to hold it since. `before` is undefined
// for a Node marked by a Hub that did not record what it owed, which may be any of it.
const owedAfter = (before: readonly string[] | undefined, { owed, staged }: AppliedWork) => [
  ...new Set([...owed, ...staged.filter((id) => before?.includes(id) ?? true)]),
];

export function behindStore(database: Database): BehindStore {
  const runs = runStore(database);
  const upsert = database.query(
    `INSERT INTO node_behind (node, reason, detail, run, since, recorded_at,needs_sudo,owed)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5,?6,?7)
     ON CONFLICT (node) DO UPDATE SET
       reason = excluded.reason, needs_sudo=excluded.needs_sudo, owed=excluded.owed,
       detail = excluded.detail,
       run = excluded.run,
       recorded_at = MAX(recorded_at, excluded.recorded_at)`,
  );
  const find = database.query<BehindRow, [string]>('SELECT * FROM node_behind WHERE node = ?');
  const remove = database.query('DELETE FROM node_behind WHERE node = ?');
  const forget = database.query<{ node: string }, [string | null]>(
    'DELETE FROM node_behind WHERE ?1 IS NULL OR node = ?1 RETURNING node',
  );

  // What the run of the mark completed is delivered, whatever an edit made of its declaration since.
  const owedOf = ({ owed, reason, run }: BehindRow): readonly string[] | undefined => {
    if (owed === null) {
      return undefined;
    }
    const pushed = run !== null && (reason === 'applying' || reason === 'unreached');
    const operations = pushed ? runs.get(runIdentitySchema.parse(run))?.operations : undefined;
    return operationIds
      .parse(JSON.parse(owed))
      .filter((id) => !operations?.some((op) => op.id === id && op.status === 'completed'));
  };

  const clear = (node: NodeIdentity, plannedAt: string): 'cleared' | 'kept' => {
    const row = find.get(node);
    if (row === null) {
      return 'cleared';
    }
    if (row.recorded_at >= plannedAt || runs.inProgress(node) !== undefined) {
      return 'kept';
    }
    needRaise(database);
    remove.run(node);
    return 'cleared';
  };

  return {
    clear: (node, plannedAt) => {
      assertInstant('plannedAt', plannedAt);
      return recordRaising(database, () => clear(node, plannedAt));
    },
    forget: (node) =>
      forget
        .all(node ?? null)
        .map((row) => nodeIdentitySchema.parse(row.node))
        .toSorted(),
    get: (node) => {
      const row = find.get(node);
      return row === null
        ? undefined
        : {
            detail: row.detail,
            ...(row.needs_sudo ? { needsSudo: true } : {}),
            node: nodeIdentitySchema.parse(row.node),
            reason: row.reason,
            recordedAt: row.recorded_at,
            run: row.run === null ? undefined : runIdentitySchema.parse(row.run),
            since: row.since,
          };
    },
    mark: (node, reason, detail, run, at, needsSudo, work) => {
      assertInstant('at', at);
      recordRaising(database, () => {
        const row = find.get(node);
        const before = row === null ? [] : owedOf(row);
        const owed = work === undefined ? before : owedAfter(before, work);
        // The Hub marks a Node again at its reports, which owes the Node nothing new.
        const owesMore = row === null || owed?.some((id) => before?.includes(id) === false);
        if (work !== undefined && owesMore) {
          needRaise(database);
        }
        const recorded = owed === undefined ? null : JSON.stringify(owed);
        upsert.run(node, reason, detail, run ?? null, at, needsSudo ? 1 : 0, recorded);
      });
    },
    owed: (node) => {
      const row = find.get(node);
      return row === null ? [] : (owedOf(row) ?? []);
    },
    owes: (node, staged) => {
      const row = find.get(node);
      const owed = row === null ? [] : owedOf(row);
      return staged.some((id) => owed?.includes(id) ?? true);
    },
  };
}
