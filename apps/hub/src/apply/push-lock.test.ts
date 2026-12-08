import type { Database } from 'bun:sqlite';
import { realpathSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { at, nodeReporter } from './fixture.js';
import { holdStalePending, pushLockFolder, takePushLock } from './push-lock.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
let directory = '';
let database: Database;

beforeEach(() => {
  directory = makeScratchDirectory('hub-push-lock');
  database = openDatabase(join(directory, 'hub.db'));
});

afterEach(() => {
  database.close();
});

// A pending run for `node`, which the Hub heard a log from first.
function pending(node: typeof nodeA) {
  nodeCredentials(database).pair(node, at(0));
  const reporter = nodeReporter(database, node);
  reporter.report();
  const run = newRunIdentity();
  runStore(database).recordPending(node, run, reporter.log, [], at(1));
  return run;
}

test('the push locks live in a folder beside the database, the same through a symbolic link', () => {
  const link = join(makeScratchDirectory('hub-push-lock-link'), 'state');
  symlinkSync(directory, link);
  expect(pushLockFolder(join(directory, 'hub.db'))).toBe(join(realpathSync(directory), 'push'));
  expect(pushLockFolder(join(link, 'hub.db'))).toBe(pushLockFolder(join(directory, 'hub.db')));
});

test('the push locks folder is the same for a symbolic link to the database file itself', () => {
  const elsewhere = makeScratchDirectory('hub-push-lock-file-link');
  symlinkSync(join(directory, 'hub.db'), join(elsewhere, 'alias.db'));
  expect(pushLockFolder(join(elsewhere, 'alias.db'))).toBe(
    pushLockFolder(join(directory, 'hub.db')),
  );
});

test('a Node’s push lock is taken once, in a folder only its owner can enter, and again after release', () => {
  const folder = pushLockFolder(join(directory, 'hub.db'));
  const lock = takePushLock(folder, nodeA);
  expect(lock).toBeDefined();
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(takePushLock(folder, nodeA)).toBeUndefined();
  expect(takePushLock(folder, nodeB)).toBeDefined();
  lock?.release();
  expect(takePushLock(folder, nodeA)).toBeDefined();
});

test('the start-up sweep holds a pending run as unanswered when no pusher holds the Node’s lock', () => {
  const run = pending(nodeA);
  const folder = pushLockFolder(join(directory, 'hub.db'));
  expect(holdStalePending(database, folder, at(2))).toBe(1);
  expect(runStore(database).get(run)?.outcome).toBe('unanswered');
  // The sweep let go of the lock when it was done.
  expect(takePushLock(folder, nodeA)).toBeDefined();
});

test('the sweep skips a Node whose push lock is held, and holds the others', () => {
  const held = pending(nodeA);
  const stale = pending(nodeB);
  const folder = pushLockFolder(join(directory, 'hub.db'));
  const lock = takePushLock(folder, nodeA);
  expect(holdStalePending(database, folder, at(2))).toBe(1);
  expect(runStore(database).get(held)?.outcome).toBe('pending');
  expect(runStore(database).get(stale)?.outcome).toBe('unanswered');
  lock?.release();
});
