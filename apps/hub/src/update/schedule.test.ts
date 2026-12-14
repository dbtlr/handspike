import { join } from 'node:path';

import { logIdentitySchema, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import type { UpdateCause } from '../database/updates.js';
import type { UpdateRunner } from './runner.js';
import { updateScheduler } from './schedule.js';

// When the Hub starts the steps on its own (ADR-0040), over a stand-in runner that records each ask.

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

function harness() {
  const database = openDatabase(join(makeScratchDirectory('update-schedule-'), 'hub.db'));
  const asked: [NodeIdentity, UpdateCause][] = [];
  const release = Promise.withResolvers<undefined>();
  let stopped = false;
  const runner: UpdateRunner = {
    bring: async (node, cause) => {
      asked.push([node, cause]);
      await release.promise;
      return { kind: 'current', step: 1 };
    },
    stop: () => {
      stopped = true;
    },
  };
  const warnings: string[] = [];
  const scheduler = updateScheduler({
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

test('a sweep asks for every paired Node with an Agent address, and stop stops the runner', async () => {
  const h = harness();
  const credentials = nodeCredentials(h.database);
  pairForTest(h.database, nodeA, at, 'http://192.0.2.10:7421');
  pairForTest(h.database, nodeB, at);
  pairForTest(h.database, nodeC, at, 'http://192.0.2.12:7421');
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
