import type { Database } from 'bun:sqlite';

import { canonicalJson } from '@handspike/api/json.js';
import { assertInstant } from '@handspike/service/migrations.js';
import { z } from 'zod';

import type { ProcedureRunIdentity } from './procedures.js';

// What each rollout stage released, by the names of its procedure and stage. The serving Hub writes
// a release before it sends anything of the stage. Nothing but a later release changes one.

export type StageRef = { readonly procedure: string; readonly stage: string };

/** The text of one thing on one Node, as a stage released it. */
export type ReleasedText = {
  /** The id of the operation that manages the thing. */
  readonly thing: string;
  readonly node: string;
  /** The declaration's kind and name, for a person. */
  readonly name: string;
  /** The digest of the declaration as the Node composed it, or null where it declared none. */
  readonly text: string | null;
  /** The entries of the stage's list that named the thing. */
  readonly entries: readonly string[];
};

export type ReleaseStore = {
  /** What `stage` released, or `undefined` before its first release. */
  of: (stage: StageRef) => readonly ReleasedText[] | undefined;
  /** Records a release: `texts` replace what the stage released before of the same things. */
  replace: (
    stage: StageRef,
    texts: readonly ReleasedText[],
    run: ProcedureRunIdentity,
    at: string,
  ) => void;
  /** Ends every missed stage, as a confirmed restore does. What the stages released stays. */
  forgetMissed: () => void;
  /** Records that a last stage finished without `node`, which has yet to match what it released. */
  miss: (node: string, stage: StageRef) => void;
  /** The stages `node` missed and has yet to catch up on. */
  missed: (node: string) => readonly StageRef[];
  /**
   * Ends each of `stages` for `node`, which a plan that started at `plannedAt` found to match what the
   * stage released. Ends none when the Node was marked behind at or after that: the mark may be for a
   * later release, which the plan did not read.
   */
  caughtUp: (node: string, stages: readonly StageRef[], plannedAt: string) => void;
};

const entryNames = z.array(z.string());

export function releaseStore(database: Database): ReleaseStore {
  const find = database.query<{ found: number }, [string, string]>(
    'SELECT 1 AS found FROM procedure_release WHERE procedure = ? AND stage = ?',
  );
  const texts = database.query<
    { thing: string; node: string; name: string; text: string | null; entries: string },
    [string, string]
  >(
    `SELECT thing, node, name, text, entries FROM procedure_release_text
     WHERE procedure = ? AND stage = ? ORDER BY thing, node`,
  );
  const upsert = database.query(
    `INSERT INTO procedure_release (procedure, stage, procedure_run, released_at) VALUES (?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET procedure_run = excluded.procedure_run,
       released_at = excluded.released_at`,
  );
  const drop = database.query(
    'DELETE FROM procedure_release_text WHERE procedure = ? AND stage = ? AND thing = ?',
  );
  const insert = database.query(
    `INSERT INTO procedure_release_text (procedure, stage, thing, node, name, text, entries)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const replace = database.transaction(
    (
      { procedure, stage }: StageRef,
      released: readonly ReleasedText[],
      run: ProcedureRunIdentity,
      at: string,
    ) => {
      upsert.run(procedure, stage, run, at);
      for (const thing of new Set(released.map((each) => each.thing))) {
        drop.run(procedure, stage, thing);
      }
      for (const { entries, name, node, text, thing } of released) {
        insert.run(procedure, stage, thing, node, name, text, canonicalJson(entries));
      }
    },
  );
  const insertMissed = database.query(
    'INSERT OR IGNORE INTO procedure_missed (node, procedure, stage) VALUES (?, ?, ?)',
  );
  const findMissed = database.query<{ procedure: string; stage: string }, [string]>(
    'SELECT procedure, stage FROM procedure_missed WHERE node = ? ORDER BY procedure, stage',
  );
  const endMissed = database.query(
    `DELETE FROM procedure_missed WHERE node = ?1 AND procedure = ?2 AND stage = ?3
       AND NOT EXISTS (SELECT 1 FROM node_behind WHERE node = ?1 AND recorded_at >= ?4)`,
  );
  return {
    caughtUp: (node, stages, plannedAt) => {
      assertInstant('plannedAt', plannedAt);
      for (const { procedure, stage } of stages) {
        endMissed.run(node, procedure, stage, plannedAt);
      }
    },
    forgetMissed: () => {
      database.run('DELETE FROM procedure_missed');
    },
    miss: (node, { procedure, stage }) => {
      insertMissed.run(node, procedure, stage);
    },
    missed: (node) => findMissed.all(node).map(({ procedure, stage }) => ({ procedure, stage })),
    of: ({ procedure, stage }) =>
      find.get(procedure, stage) === null
        ? undefined
        : texts.all(procedure, stage).map(({ entries, name, node, text, thing }) => ({
            entries: entryNames.parse(JSON.parse(entries)),
            name,
            node,
            text,
            thing,
          })),
    replace: (stage, released, run, at) => {
      assertInstant('at', at);
      replace.immediate(stage, released, run, at);
    },
  };
}
