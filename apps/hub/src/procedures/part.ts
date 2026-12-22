import type { Database } from 'bun:sqlite';

import { describePlanRefusal } from '@handspike/api/describe.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { ListedStage } from '@handspike/engine/fleet/rollouts.js';
import { stageOf } from '@handspike/engine/fleet/rollouts.js';

import { basisMoved } from '../apply/apply.js';
import { planPart } from '../apply/plan.js';
import { procedureStore } from '../database/procedures.js';
import type { Missed, ProcedureStageRef } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import type { StageRef } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import { releaseOf } from '../rollouts/gate.js';
import { isPaired, recordMissed } from '../rollouts/missed.js';
import type { RunPusher } from '../runs/push.js';
import { withoutSource } from './describe.js';
import { hide, sensitiveValues } from './listed.js';

// A rollout stage's moves in the serving Hub: it releases, then plans each Node's part from what the
// Node reports and sends it. Each move is recorded before the next one starts.

export type PartSettings = {
  readonly checkout: string;
  readonly database: Database;
  readonly now: () => string;
  readonly pusher: RunPusher;
  /** Whether the Hub still sends. */
  readonly admit: () => boolean;
};

/** Every rollout stage as one reading of the folder has them, and the one that runs. */
export type RolloutReading = {
  readonly stage: ListedStage;
  readonly stages: readonly ListedStage[];
  /** The Nodes a stage before it selects, whose listed steps that stage may have undone. */
  readonly follows: ReadonlySet<string>;
};

/** Records that the last stage goes on without `node`, which catches up when it can. */
export function finishWithout(
  { database, now }: Pick<PartSettings, 'database' | 'now'>,
  at: ProcedureStageRef,
  stage: StageRef,
  node: NodeIdentity,
): void {
  const missed: Missed = isPaired(database, node) ? 'behind' : 'unpaired';
  database
    .transaction(() => {
      procedureStore(database).miss(at.run, at.stage, node, missed);
      if (missed === 'behind') {
        const busy = runStore(database).inProgress(node) !== undefined;
        recordMissed(database, node, stage, busy ? 'run-in-progress' : 'unreached', now());
      }
    })
    .immediate();
}

/**
 * Records that the stage runs and what it releases, and leaves out the Nodes of `without`. Nothing of
 * the stage has reached any Node before this, and nothing after it withdraws the release.
 */
export function recordRelease(
  settings: Pick<PartSettings, 'database' | 'now'>,
  at: ProcedureStageRef,
  stage: ListedStage,
  without: readonly NodeIdentity[],
): void {
  const { database, now } = settings;
  const releases = releaseStore(database);
  database
    .transaction(() => {
      releases.replace(stage, releaseOf(stage, releases.of(stage)), at.run, now());
      procedureStore(database).advance(at.run, at.stage, 'running');
      for (const node of without) {
        finishWithout(settings, at, stage, node);
      }
    })
    .immediate();
}

/** How often a part is planned again for a Node that reports while the Hub is about to send it. */
const planTries = 5;

/**
 * Plans the part of `node`, whose push lock the caller holds, and sends it. A Node that reported since
 * is planned again, so the part is always for the state the Hub last heard. A part that cannot be
 * sent is recorded as a problem. One that did not arrive is left for the caller to send again.
 */
export async function sendPart(
  { admit, checkout, database, now, pusher }: PartSettings,
  at: ProcedureStageRef,
  { follows, stage, stages }: RolloutReading,
  node: NodeIdentity,
): Promise<void> {
  const store = procedureStore(database);
  const context = { checkout, database, now, recheckSteps: follows.has(node), stages };
  const secrets = sensitiveValues(stage.nodes.get(node)?.composed.variables ?? new Map());
  // The record outlives the run, and the reason and the status repeat what it says.
  const shown = (detail: string) => String(hide(detail, secrets));
  for (let tried = 0; tried < planTries && admit(); tried += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one plan after another.
    const part = await planPart(context, node, stage);
    if (part.kind === 'refused') {
      const detail = shown(withoutSource(describePlanRefusal(part.refusal, node)));
      store.planned(at.run, at.stage, node, { problems: [{ detail }], sends: false });
      return;
    }
    const { basis, declarations, run } = part;
    const problems = declarations.flatMap(({ name, problem }) =>
      problem === undefined ? [] : [{ detail: shown(problem), name }],
    );
    store.planned(at.run, at.stage, node, { problems, sends: run.length > 0 });
    if (run.length === 0) {
      return;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one push after another.
    const result = await pusher.pushRun(
      node,
      run.map(({ operation }) => operation),
      {
        admit: () => admit() && !basisMoved(database, node, basis),
        // The Node's own rules decide what may run as root. What completes needed no password.
        authorized: true,
        changes: run.flatMap(({ changes = [], operation }) =>
          changes.map((change) => ({
            ...change,
            detail: `${stageOf(stage)}: ${change.detail}`,
            operation: operation.id,
          })),
        ),
        procedure: at,
      },
    );
    if (result.kind === 'not-pushed' && result.reason.kind === 'malformed') {
      const detail = shown(result.reason.detail);
      store.planned(at.run, at.stage, node, { problems: [...problems, { detail }], sends: false });
    }
    if (result.kind !== 'not-admitted') {
      return;
    }
  }
}
