import type { Database } from 'bun:sqlite';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { readActivity } from './activity.js';
import { behindStore } from './behind.js';
import { readJobs } from './jobs.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';

const node = nodeIdentitySchema.parse('node-a');
const installed = {
  digest: 'a'.repeat(64),
  installation: 'first',
  installedAt: at(-60_000),
  name: 'backup',
  registered: true,
  schedule: { at: ['07:00'] },
  system: false,
};
const captured = (rows = [installed], zone = 'America/New_York') => ({
  jobs: { data: { rows, session: true, zone }, provider: 'jobs', status: 'captured' },
});
let database: Database;
beforeEach(() => {
  database = openDatabase(`${makeScratchDirectory('job-status')}/hub.db`);
});
afterEach(() => {
  database.close();
});

test('use the Node clock and wait for positive evidence of a miss even while disconnected', () => {
  const reporter = nodeReporter(database, node, () => at(-60_000));
  reporter.report({ observed: captured() });
  expect(readJobs(database, node, at(-1))).toMatchObject([{ name: 'backup', status: 'pending' }]);
  expect(readJobs(database, node, at(60_000))).toMatchObject([
    { mayStillRun: true, scheduledAt: at(0), status: 'awaiting-report', zone: 'America/New_York' },
  ]);
  expect(readActivity(database, node)).toEqual([]);
  reporter.report({
    extra: [
      {
        kind: 'occurrence',
        payload: { event: 'missed', installation: 'first', name: 'backup', scheduledAt: at(0) },
      },
    ],
  });
  expect(readJobs(database, node, at(60_000))).toMatchObject([
    { scheduledAt: at(0), status: 'missed' },
  ]);
});

test('a new Agent log leaves native work open and a late result settles only the original installation', () => {
  const first = nodeReporter(database, node);
  const start = {
    event: 'started',
    installation: 'first',
    name: 'backup',
    scheduledAt: at(0),
    startedAt: at(200),
  };
  first.report({ extra: [{ kind: 'occurrence', payload: start }], observed: captured() });
  expect(readJobs(database, node, at(1000))).toMatchObject([{ status: 'started' }]);
  const second = nodeReporter(database, node, () => at(2000));
  second.report({ observed: { jobs: { provider: 'jobs', status: 'failed' } } });
  expect(readJobs(database, node, at(2000))).toMatchObject([
    {
      mayStillRun: true,
      observation: 'unknown',
      occurrence: start,
      registered: true,
      status: 'unknown',
    },
  ]);
  expect(readActivity(database, node)).toMatchObject([{ event: 'started' }]);
  const completed = { ...start, event: 'completed', exitCode: 0, finishedAt: at(3000) };
  second.report({ extra: [{ kind: 'occurrence', payload: completed }] });
  expect(readJobs(database, node, at(4000))).toMatchObject([
    { occurrence: completed, status: 'completed' },
  ]);
  second.report({
    observed: captured([{ ...installed, installation: 'replacement', installedAt: at(4000) }]),
  });
  expect(readJobs(database, node, at(5000))).toMatchObject([
    { installation: 'replacement', status: 'pending' },
  ]);
  second.report({ observed: captured([]) });
  expect(readJobs(database, node, at(6000))).toEqual([]);
  expect(readActivity(database, node)).toMatchObject([
    { event: 'started' },
    { event: 'completed', occurrence: completed },
  ]);
});

test('a change of time zone cannot invent an earlier occurrence under the new clock', () => {
  let now = at(-60_000);
  const reporter = nodeReporter(database, node, () => now);
  reporter.report({ observed: captured() });
  now = at(4 * 3600_000);
  reporter.report({ observed: captured([installed], 'America/Los_Angeles') });
  expect(readJobs(database, node, now)).toMatchObject([
    { scheduledAt: at(0), zone: 'America/Los_Angeles' },
  ]);
  expect(readJobs(database, node, at(27 * 3600_000))).toMatchObject([
    { scheduledAt: at(27 * 3600_000) },
  ]);
});

test('late evidence repairs an unknown occurrence and replay cannot erase the result', () => {
  const reporter = nodeReporter(database, node);
  reporter.report({ observed: captured() });
  const identity = { installation: 'first', name: 'backup', scheduledAt: at(0) };
  const unknown = { kind: 'occurrence', payload: { ...identity, event: 'unknown' } } as const;
  reporter.report({ extra: [unknown] });
  expect(readJobs(database, node, at(2000))).toMatchObject([{ status: 'unknown' }]);
  const failed = {
    ...identity,
    event: 'failed',
    exitCode: 4,
    finishedAt: at(3000),
    startedAt: at(10),
  };
  reporter.report({ extra: [{ kind: 'occurrence', payload: failed }, unknown] });
  expect(readJobs(database, node, at(5000))).toMatchObject([
    { occurrence: failed, status: 'failed' },
  ]);
  expect(readActivity(database, node)).toMatchObject([{ event: 'unknown' }, { event: 'failed' }]);
});

test('a job that never reached activation has no expected occurrence', () => {
  const reporter = nodeReporter(database, node, () => at(-60_000));
  const incomplete = { ...installed, enabled: false, registered: false };
  reporter.report({ observed: captured([incomplete]) });
  const jobs = readJobs(database, node, at(120000));
  expect(jobs).toMatchObject([{ name: 'backup', registered: false, status: 'not-scheduled' }]);
  expect(jobs?.[0]).not.toHaveProperty('scheduledAt');
});

test('a delayed capture uses every runner boundary even when the Agent missed a zone', () => {
  const day = '2026-12-16T';
  const time = (clock: string) => `${day + clock}:00.000Z`;
  const row = {
    ...installed,
    installedAt: time('09:00'),
    schedule: { at: ['10:00'] },
    zones: [
      { since: time('09:00'), zone: 'America/Los_Angeles' },
      { since: time('13:00'), zone: 'UTC' },
      { since: time('14:00'), zone: 'America/New_York' },
    ],
  };
  const reporter = nodeReporter(database, node, () => time('14:30'));
  reporter.report({ observed: captured([row], 'UTC') });
  expect(readJobs(database, node, time('14:30'))).toMatchObject([
    { status: 'pending', zone: 'America/New_York' },
  ]);
  expect(readActivity(database, node)).toEqual([]);
  expect(readJobs(database, node, time('15:00'))).toMatchObject([
    { scheduledAt: time('15:00'), status: 'awaiting-report' },
  ]);
});

test('a later zone report keeps the real failure visible across a log change', () => {
  const since = at(-60_000);
  const row = {
    ...installed,
    zones: [
      { since, zone: 'America/New_York' },
      { since: at(60_000), zone: 'UTC' },
    ],
  };
  const occurrence = {
    event: 'failed',
    exitCode: 1,
    finishedAt: at(40000),
    installation: 'first',
    name: 'backup',
    scheduledAt: at(0),
    startedAt: at(5000),
  };
  nodeReporter(database, node).report({ extra: [{ kind: 'occurrence', payload: occurrence }] });
  nodeReporter(database, node, () => at(120_000)).report({ observed: captured([row], 'UTC') });
  expect(readJobs(database, node, at(120_000))).toMatchObject([
    { occurrence, scheduledAt: at(0), status: 'failed' },
  ]);
});

test('a job an apply still owes is listed while the Node holds no installation of it', () => {
  pairForTest(database, node, at(-120_000));
  const reporter = nodeReporter(database, node, () => at(-60_000));
  reporter.report({ observed: captured([]) });
  const behind = behindStore(database);
  const owe = (owed: string[]) => {
    behind.mark(node, 'incomplete', 'Run ended.', undefined, at(0), false, { owed, staged: [] });
  };
  owe(['files.file:~/a', 'jobs.schedule:backup']);
  expect(readJobs(database, node, at(1000))).toEqual([
    {
      mayStillRun: false,
      name: 'backup',
      observation: 'captured',
      status: 'not-scheduled',
      verifiedAt: at(-60_000),
      zone: 'America/New_York',
    },
  ]);
  reporter.report({ observed: captured() });
  expect(readJobs(database, node, at(-1))).toMatchObject([
    { installation: 'first', name: 'backup', status: 'pending' },
  ]);
  reporter.report({ observed: captured([]) });
  owe(['files.file:~/a']);
  expect(readJobs(database, node, at(1000))).toEqual([]);
});

test('an owed job says it may still run when the Hub cannot tell what the Node holds', () => {
  pairForTest(database, node, at(-120_000));
  nodeReporter(database, node).report({ observed: captured([{ ...installed, name: 'other' }]) });
  nodeReporter(database, node, () => at(2000)).report({
    observed: { jobs: { provider: 'jobs', status: 'failed' } },
  });
  behindStore(database).mark(node, 'incomplete', 'Run ended.', undefined, at(0), false, {
    owed: ['jobs.schedule:backup'],
    staged: [],
  });
  expect(readJobs(database, node, at(3000))).toMatchObject([
    { mayStillRun: true, name: 'backup', observation: 'unknown', status: 'not-scheduled' },
    { name: 'other', observation: 'unknown' },
  ]);
});

// A drift check that found the job backup gone.
const driftAt = (checked: number) => ({
  checkedAt: at(checked),
  omitted: 0,
  things: [
    {
      detail: 'found null',
      formula: 'jobs.schedule',
      formulaVersion: 1,
      outcome: 'drifted' as const,
      since: at(checked),
      thing: 'jobs.schedule:backup',
    },
  ],
});

test('a job the Agent keeps and found gone is listed until a newer capture', () => {
  const reporter = nodeReporter(database, node, () => at(-60_000));
  reporter.report({ drift: driftAt(-120_000), observed: captured([]) });
  expect(readJobs(database, node, at(0))).toEqual([]);
  reporter.report({ drift: driftAt(-30_000) });
  expect(readJobs(database, node, at(0))).toMatchObject([
    { mayStillRun: false, name: 'backup', status: 'not-scheduled' },
  ]);
});
