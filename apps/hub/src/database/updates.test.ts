import { join } from 'node:path';

import {
  newAttemptIdentity,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { openDatabase } from './open.js';
import { updateStore } from './updates.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const t = (seconds: number): string =>
  new Date(Date.UTC(2026, 11, 9, 12, 0, seconds)).toISOString();

const store = () => updateStore(openDatabase(join(makeScratchDirectory('updates-'), 'hub.db')));

test('step 1 starts over, step 2 keeps its failure, and both failures stay once the operator holds', () => {
  const updates = store();
  expect(updates.get(nodeA)).toBeUndefined();
  const first = newAttemptIdentity();
  updates.startStep(nodeA, '0.5.2', 1, first, 'report', t(0));
  expect(updates.get(nodeA)).toMatchObject({ attempt: first, since: t(0), state: 'step-1' });
  updates.endStep(nodeA, 'failed', 'The Agent refused the call: wrong_platform.', undefined, t(1));
  expect(updates.get(nodeA)).toMatchObject({
    attempt: undefined,
    state: 'step-1',
    step1Failure: 'The Agent refused the call: wrong_platform.',
  });
  const second = newAttemptIdentity();
  updates.startStep(nodeA, '0.5.2', 2, second, 'report', t(2));
  updates.endStep(nodeA, 'failed', 'agent.service failed.', 'operator', t(3));
  expect(updates.get(nodeA)).toMatchObject({
    state: 'operator',
    step1Failure: 'The Agent refused the call: wrong_platform.',
    step2Failure: 'agent.service failed.',
  });
  expect(updates.attempts(nodeA).map((each) => [each.step, each.ended?.outcome])).toEqual([
    [1, 'failed'],
    [2, 'failed'],
  ]);

  updates.startStep(nodeA, '0.5.2', 1, newAttemptIdentity(), 'operator', t(4));
  expect(updates.get(nodeA)).toMatchObject({
    since: t(4),
    state: 'step-1',
    step1Failure: undefined,
    step2Failure: undefined,
  });
  updates.endStep(nodeA, 'succeeded', 'A report named the attempt.', 'current', t(5));
  expect(updates.get(nodeA)?.state).toBe('current');
});

test('step 2 starts only after step 1 at the same version, and nothing ends when no step is under way', () => {
  const updates = store();
  expect(() => {
    updates.startStep(nodeA, '0.5.2', 2, newAttemptIdentity(), 'schedule', t(0));
  }).toThrow(/after step 1/u);
  expect(() => {
    updates.endStep(nodeA, 'failed', 'x', 'operator', t(0));
  }).toThrow(/No step/u);
});

test('the target is the last one learned, from SSH or a report', () => {
  const updates = store();
  expect(updates.target(nodeA)).toBeUndefined();
  updates.recordTarget(nodeA, 'linux-x64', 'ssh', t(0));
  updates.recordTarget(nodeA, 'linux-x64-musl', 'report', t(1));
  expect(updates.target(nodeA)).toEqual({
    recordedAt: t(1),
    source: 'report',
    target: 'linux-x64-musl',
  });
});

test('an accepted update is not back until a report from another instance, whatever attempt follows', () => {
  const database = openDatabase(join(makeScratchDirectory('updates-'), 'hub.db'));
  const updates = updateStore(database);
  const old = newInstanceIdentity();
  const heard = (instance: string, at: string) => {
    database.run(
      `INSERT OR REPLACE INTO node_report (node, heard_at, instance, agent_version, interval_seconds, formulas, completed_attempts)
       VALUES (?, ?, ?, '0.5.1', 900, '[]', '[]')`,
      [nodeA, at, instance],
    );
  };
  // The last report before the update came from an earlier start of the Agent.
  heard(newInstanceIdentity(), t(0));
  const first = newAttemptIdentity();
  updates.startStep(nodeA, '0.5.2', 1, first, 'report', t(1));
  updates.recordAccepted(first, old, t(2));
  expect(updates.get(nodeA)?.notBack).toEqual({ at: t(2), version: '0.5.2' });
  updates.endStep(nodeA, 'failed', 'x', 'operator', t(3));
  updates.startStep(nodeA, '0.5.3', 1, newAttemptIdentity(), 'schedule', t(4));
  heard(old, t(5));
  expect(updates.get(nodeA)?.notBack).toEqual({ at: t(2), version: '0.5.2' });
  heard(newInstanceIdentity(), t(6));
  expect(updates.get(nodeA)?.notBack).toBeUndefined();
});
