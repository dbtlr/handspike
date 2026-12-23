import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { stageOf } from '@handspike/engine/fleet/rollouts.js';

import { behindStore } from '../database/behind.js';
import type { BehindReason } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { releaseStore } from '../database/releases.js';
import type { StageRef } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import { needRaise, recordRaising } from '../store/state.js';

/** Whether `node` is a Node of this Hub, and not a machine that is still to be paired. */
export function isPaired(database: Database, node: NodeIdentity): boolean {
  const pairing = nodeCredentials(database).node(node);
  return pairing !== undefined && pairing.revokedAt === undefined;
}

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
