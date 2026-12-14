import { logIdentitySchema, newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { pushLockFolder, takePushLock } from '../apply/push-lock.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { runStore } from '../database/runs.js';
import { afterOpenForCalls } from './links.js';
import { runPusher } from './push.js';
import { scriptedCalls } from './scripted-calls.js';

// What the serving Hub does once a Node's Agent connection is open for calls (ADR-0054): it
// withdraws the Node's unanswered runs, then starts its steps, over scripted connections.

const nodeA = nodeIdentitySchema.parse('node-a');
const log = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
const at = '2026-12-14T12:00:00.000Z';
const now = (): string => at;

function harness() {
  const databasePath = `${makeScratchDirectory('hub-links-')}/hub.db`;
  const database = openDatabase(databasePath);
  pairForTest(database, nodeA, at);
  // The Node reported under its log, which its runs name.
  reportRecorder(database, now)(
    nodeA,
    reportSchema.parse({
      completedAttempts: [],
      entries: [],
      formulas: [],
      instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
      intervalSeconds: 900,
      log: { createdAt: at, identity: log, origin: { kind: 'first-start' } },
      versions: { agent: '0.5.2', cli: '0.5.2' },
    }),
  );
  // What happened, in order: each call the Hub sent, and each time the steps were asked for.
  const happened: string[] = [];
  const calls = scriptedCalls({
    answer: (call) => {
      happened.push(`call ${call.name}`);
      // The Agent's current log is not the run's, so the withdrawal settles the run.
      return { body: { code: 'log_changed' }, kind: 'answer', status: 409 };
    },
    version: '0.5.2',
  });
  const pusher = runPusher({ calls, database, now, version: '0.5.2' });
  const warnings: string[] = [];
  const handle = afterOpenForCalls({
    database,
    now,
    pushLocks: pushLockFolder(databasePath),
    pusher,
    updates: {
      afterOpenForCalls: async (node: NodeIdentity) => {
        happened.push(`steps ${node}`);
      },
    },
    warn: (message) => warnings.push(message),
  });
  return { database, databasePath, handle, happened, warnings };
}

test('an unanswered run is withdrawn once the connection is open for calls, before any step starts', async () => {
  const h = harness();
  const runs = runStore(h.database);
  const run = newRunIdentity();
  runs.recordPending(nodeA, run, log, [], at, false);
  runs.recordUnanswered(run, at);
  await h.handle(nodeA);
  expect(h.happened).toEqual(['call withdraw', 'steps node-a']);
  expect(runs.get(run)?.outcome).toBe('withdrawn');
  expect(h.warnings).toEqual([]);
});

test('a run a pusher that died left pending is held as unanswered and withdrawn', async () => {
  const h = harness();
  const runs = runStore(h.database);
  const run = newRunIdentity();
  runs.recordPending(nodeA, run, log, [], at, false);
  await h.handle(nodeA);
  expect(h.happened).toEqual(['call withdraw', 'steps node-a']);
  expect(runs.get(run)?.outcome).toBe('withdrawn');
});

test('a push under way keeps its run, which its pusher settles, and the steps are still asked for', async () => {
  const h = harness();
  const runs = runStore(h.database);
  const run = newRunIdentity();
  runs.recordPending(nodeA, run, log, [], at, false);
  const lock = takePushLock(pushLockFolder(h.databasePath), nodeA);
  try {
    await h.handle(nodeA);
  } finally {
    lock?.release();
  }
  expect(h.happened).toEqual(['steps node-a']);
  expect(runs.get(run)?.outcome).toBe('pending');
});
