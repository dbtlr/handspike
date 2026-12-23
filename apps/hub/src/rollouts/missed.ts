import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { stageOf } from '@handspike/engine/fleet/rollouts.js';

import { behindStore } from '../database/behind.js';
import type { BehindReason } from '../database/behind.js';
import { isPaired } from '../database/pairing.js';
import { procedureStore } from '../database/procedures.js';
import type { Missed, ProcedureRunIdentity, ProcedureStageRef } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import type { StageRef } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import { needRaise, recordRaising } from '../store/state.js';

/**
 * Records that a last stage finished without `node`, which is behind until it matches what the stage
 * released. The Node may be in the middle of another push, so this takes no push lock: a plan made
 * before this mark never clears it, and every later mark keeps it. The mark of an apply whose run is
 * still in progress keeps its reason and run, which tell what that apply delivers, also when the
 * push of that run got no answer and the Agent may have taken it.
 */
export function recordMissed(
  database: Database,
  node: NodeIdentity,
  stage: StageRef,
  reason: Extract<BehindReason, 'run-in-progress' | 'unreached'>,
  at: string,
): void {
  recordRaising(database, () => {
    needRaise(database);
    releaseStore(database).miss(node, stage);
    const detail = `It missed ${stageOf(stage)}, and catches up on what the stage released.`;
    const behind = behindStore(database);
    const held = behind.get(node);
    const run = runStore(database).inProgress(node)?.run;
    const pushed =
      held !== undefined &&
      (held.reason === 'applying' || held.reason === 'unreached') &&
      held.run !== undefined &&
      held.run === run;
    behind.mark(node, pushed ? held.reason : reason, detail, pushed ? run : undefined, at);
  });
}

/**
 * Records that the last stage goes on without `node`, which catches up when it can. Records nothing for
 * a procedure that was stopped meanwhile.
 */
export function finishWithout(
  { database, now }: { readonly database: Database; readonly now: () => string },
  at: ProcedureStageRef,
  stage: StageRef,
  node: NodeIdentity,
): void {
  recordRaising(database, () => {
    if (!procedureStore(database).running().includes(at.run)) {
      return;
    }
    const missed: Missed = isPaired(database, node) ? 'behind' : 'unpaired';
    procedureStore(database).miss(at.run, at.stage, node, missed);
    if (missed === 'behind') {
      const busy = runStore(database).inProgress(node) !== undefined;
      recordMissed(database, node, stage, busy ? 'run-in-progress' : 'unreached', now());
    }
  });
}

/**
 * Leaves out of the run `run`, which is about to stop because the pairing of `ended` did, the other
 * Nodes that its released last stage has not finished with. As when the serving Hub stops such a stage,
 * it leaves out no Node where a listed declaration failed or cannot be delivered.
 */
export function leaveOutUnfinished(
  database: Database,
  run: ProcedureRunIdentity,
  ended: NodeIdentity,
  at: string,
): void {
  const record = procedureStore(database).get(run);
  const stage = record?.stages.at(-1);
  if (record === undefined || stage?.rollout !== true || stage.state !== 'running') {
    return;
  }
  const place = { run, stage: record.stages.length - 1 };
  const named = { procedure: record.procedure, stage: stage.name };
  for (const { missed, node, part, run: sent } of stage.nodes) {
    // A push that was refused or withdrawn has no end either: nothing of the stage reached the Node.
    const held = sent === undefined ? undefined : runStore(database).get(sent);
    const unfinished =
      missed === undefined &&
      part?.sends !== false &&
      (part?.problems ?? []).length === 0 &&
      held?.endedAt === undefined &&
      !held?.operations.some(({ status }) => status === 'failed');
    if (node !== ended && unfinished) {
      finishWithout({ database, now: () => at }, place, named, node);
    }
  }
}
