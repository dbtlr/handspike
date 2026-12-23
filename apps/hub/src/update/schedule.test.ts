import { join } from 'node:path';

import {
  logIdentitySchema,
  newAttemptIdentity,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { updateStore } from '../database/updates.js';
import type { UpdateCause } from '../database/updates.js';
import type { BringOutcome, UpdateRunner } from './runner.js';
import { updateScheduler } from './schedule.js';

// When the Hub starts the steps on its own, over a stand-in runner that records each ask.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const nodeC = nodeIdentitySchema.parse('node-c');
const at = '2026-12-09T12:00:00.000Z';

const reportAt = (agent: string, cli?: string) =>
  reportSchema.parse({
    completedAttempts: [],
    entries: [],
    formulas: [],
    instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
    intervalSeconds: 900,
    log: {
      createdAt: at,
      identity: logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d'),
      origin: { kind: 'first-start' },
    },
    versions: cli === undefined ? { agent } : { agent, cli },
  });

// The version each Node's Agent connection names, when it has one.
const connected = new Map<NodeIdentity, string>();

function harness(outcome: BringOutcome = { kind: 'current', step: 1 }) {
  connected.clear();
  const database = openDatabase(join(makeScratchDirectory('update-schedule-'), 'hub.db'));
  const asked: [NodeIdentity, UpdateCause][] = [];
  const release = Promise.withResolvers<undefined>();
  let stopped = false;
  const runner: UpdateRunner = {
    bring: async (node, cause) => {
      asked.push([node, cause]);
      await release.promise;
      return outcome;
    },
    stop: () => {
      stopped = true;
    },
  };
  const warnings: string[] = [];
  const scheduler = updateScheduler({
    calls: { agentVersion: () => connected.get(nodeA) },
    database,
    runner,
    stopBoundMs: 10,
    version: '0.5.2',
    warn: (message) => warnings.push(message),
  });
  return { asked, database, release, scheduler, stopped: () => stopped, warnings };
}

test('a report showing either program at another version starts the steps once at a time', async () => {
  const h = harness();
  h.scheduler.afterReport(nodeA, reportAt('0.5.2', '0.5.2'));
  expect(h.asked).toEqual([]);
  h.scheduler.afterReport(nodeA, reportAt('0.5.2'));
  h.scheduler.afterReport(nodeA, reportAt('0.4.0', '0.5.2'));
  expect(h.asked).toEqual([[nodeA, 'report']]);
  h.release.resolve(undefined);
  await Bun.sleep(0);
  h.scheduler.afterReport(nodeA, reportAt('0.4.0', '0.5.2'));
  expect(h.asked).toEqual([
    [nodeA, 'report'],
    [nodeA, 'report'],
  ]);
});

test('a report naming the Hub’s version while the connection names another starts the steps', () => {
  const h = harness();
  connected.set(nodeA, '0.4.0');
  h.scheduler.afterReport(nodeA, reportAt('0.5.2', '0.5.2'));
  expect(h.asked).toEqual([[nodeA, 'report']]);
});

test('a connection open for calls starts the steps of a Node not known to be at the version', async () => {
  const h = harness();
  pairForTest(h.database, nodeA, at);
  reportRecorder(h.database, () => at)(nodeA, reportAt('0.5.2', '0.5.2'));
  const atVersion = h.scheduler.afterOpenForCalls(nodeA);
  await atVersion;
  expect(h.asked).toEqual([]);
  connected.set(nodeA, '0.4.0');
  const behind = h.scheduler.afterOpenForCalls(nodeA);
  expect(h.asked).toEqual([[nodeA, 'schedule']]);
  h.release.resolve(undefined);
  await behind;
});

test('a sweep asks for every paired Node, neither revoked nor to pair again, and stop stops the runner', async () => {
  const h = harness();
  const credentials = nodeCredentials(h.database);
  pairForTest(h.database, nodeA, at);
  pairForTest(h.database, nodeB, at);
  hubCredentials(h.database).remove(nodeB);
  pairForTest(h.database, nodeC, at);
  credentials.revoke(nodeC, at);
  const swept = h.scheduler.sweep();
  expect(h.asked).toEqual([[nodeA, 'schedule']]);
  h.release.resolve(undefined);
  await swept;
  await h.scheduler.stop();
  expect(h.stopped()).toBe(true);
  h.scheduler.afterReport(nodeA, reportAt('0.4.0'));
  expect(h.asked).toHaveLength(1);
});

test('a report at the version still asks for a Node whose last steps left it to the operator', () => {
  const h = harness();
  const updates = updateStore(h.database);
  updates.startStep(nodeA, '0.5.2', 1, newAttemptIdentity(), 'schedule', at);
  updates.endStep(nodeA, 'failed', 'x', 'operator', at);
  h.scheduler.afterReport(nodeA, reportAt('0.5.2', '0.5.2'));
  expect(h.asked).toEqual([[nodeA, 'report']]);
});

test('the warning for a failed update says how to recover once, for an Agent that never came back too', async () => {
  const h = harness({ failures: ['It failed.', 'Put it back.'], kind: 'operator' });
  h.release.resolve(undefined);
  await h.scheduler.afterOpenForCalls(nodeA);
  const attempt = newAttemptIdentity();
  const updates = updateStore(h.database);
  updates.startStep(nodeA, '0.5.2', 1, attempt, 'schedule', at);
  updates.recordAccepted(attempt, newInstanceIdentity(), at);
  await h.scheduler.afterOpenForCalls(nodeA);
  expect(h.warnings).toEqual([
    'The steps to bring node-a to 0.5.2 failed: It failed. Put it back. Recover it, then run handspike-hub node update node-a.',
    'The steps to bring node-a to 0.5.2 failed: It failed. Put it back.',
  ]);
});
