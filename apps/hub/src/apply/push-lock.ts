import type { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import type { ExclusiveLock } from '@handspike/service/exclusive-lock.js';

import { runStore } from '../database/runs.js';

// One pusher per Node (ADR-0031). Whoever pushes a run to a Node holds that Node's push lock while
// its run is pending, so a pending run whose pusher no longer holds the lock was left by a pusher
// that died. The kernel releases the lock when its holder dies.

/**
 * The folder of the push locks: beside the database, in the Hub's own state folder. The database
 * file, which must exist, is resolved to its real path before its folder is taken, so a command and
 * the service that reach the database through different symbolic links, of its folders or of the
 * file itself, take the same locks.
 */
export const pushLockFolder = (databasePath: string): string =>
  join(dirname(realpathSync(databasePath)), 'push');

/**
 * Takes the push lock of `node`, in `folder`, at once or not at all: `undefined` when another
 * pusher, in this process or another, holds it. Makes the folder, for its owner alone, when it is
 * missing.
 */
export function takePushLock(folder: string, node: NodeIdentity): ExclusiveLock | undefined {
  mkdirSync(folder, { mode: 0o700, recursive: true });
  chmodSync(folder, 0o700);
  return takeExclusiveLock(join(folder, `${node}.lock`));
}

/**
 * Holds as unanswered every pending run of each Node whose push lock it can take: the pusher that
 * recorded it died with the Hub before it recorded the push's outcome, so the run may have reached
 * the Agent, and the Hub withdraws it before it next pushes to that Node (ADR-0044). A Node whose
 * lock is held has a live pusher, such as a `node apply` in flight, which records its own answer.
 * Returns how many runs it held.
 */
export function holdStalePending(database: Database, folder: string, at: string): number {
  const runs = runStore(database);
  let held = 0;
  for (const node of runs.nodesWithPendingRun()) {
    const lock = takePushLock(folder, node);
    if (lock === undefined) {
      continue;
    }
    try {
      held += runs.holdPendingAsUnanswered(node, at);
    } finally {
      lock.release();
    }
  }
  return held;
}
