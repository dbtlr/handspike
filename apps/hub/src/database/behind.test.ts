import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { behindStore } from './behind.js';
import type { BehindStore } from './behind.js';
import { advanceBarrier, networkHold } from './network-hold.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { runStore } from './runs.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
let database: Database;
let behind: BehindStore;
let log = '';
let report: ReturnType<typeof nodeReporter>['report'];

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-behind'), 'hub.db'));
  behind = behindStore(database);
  for (const node of [nodeA, nodeB]) {
    pairForTest(database, node, at(0));
  }
  const reporter = nodeReporter(database, nodeA);
  reporter.report();
  log = reporter.log;
  report = (shape) => reporter.report(shape);
});

afterEach(() => {
  database.close();
});

test('a Node with no mark is not behind', () => {
  expect(behind.get(nodeA)).toBeUndefined();
});

test('a mark records why, with the run it is about', () => {
  const run = newRunIdentity();
  behind.mark(nodeA, 'applying', 'A run is being pushed.', run, at(1));
  expect(behind.get(nodeA)).toEqual({
    detail: 'A run is being pushed.',
    node: nodeA,
    reason: 'applying',
    recordedAt: at(1),
    run,
    since: at(1),
  });
  expect(behind.get(nodeB)).toBeUndefined();
});

test('a later mark keeps since, and moves the reason and recordedAt', () => {
  behind.mark(nodeA, 'applying', 'First.', newRunIdentity(), at(1));
  behind.mark(nodeA, 'unreached', 'Second.', undefined, at(5));
  expect(behind.get(nodeA)).toMatchObject({
    detail: 'Second.',
    reason: 'unreached',
    recordedAt: at(5),
    run: undefined,
    since: at(1),
  });
});

test('a mark never moves recordedAt back', () => {
  behind.mark(nodeA, 'applying', 'First.', undefined, at(5));
  behind.mark(nodeA, 'held', 'Second.', undefined, at(2));
  expect(behind.get(nodeA)).toMatchObject({ reason: 'held', recordedAt: at(5), since: at(5) });
});

test('a plan that started after the last mark clears it', () => {
  behind.mark(nodeA, 'held', 'Held.', undefined, at(1));
  expect(behind.clear(nodeA, at(2))).toBe('cleared');
  expect(behind.get(nodeA)).toBeUndefined();
});

test('a plan that started before the last mark keeps it', () => {
  behind.mark(nodeA, 'held', 'Held.', undefined, at(3));
  expect(behind.clear(nodeA, at(2))).toBe('kept');
  expect(behind.clear(nodeA, at(3))).toBe('kept');
  expect(behind.get(nodeA)).toBeDefined();
});

test('a clear keeps the mark while a run of the Node is in progress', () => {
  behind.mark(nodeA, 'applying', 'Applying.', undefined, at(1));
  const run = newRunIdentity();
  runStore(database).recordPending(nodeA, run, log as never, [], at(1));
  expect(behind.clear(nodeA, at(9))).toBe('kept');
  runStore(database).recordRefused(run, 'refused', 'No.', at(2));
  expect(behind.clear(nodeA, at(9))).toBe('cleared');
});

test('clearing a Node that is not behind clears', () => {
  expect(behind.clear(nodeA, at(1))).toBe('cleared');
});

test('a network change that succeeds after a restore ended every mark leaves the Node not behind', () => {
  const run = newRunIdentity();
  const operation = 'scripts.step:route';
  const change = {
    attended: true,
    barrier: true,
    formula: 'scripts.step',
    formulaVersion: 1,
    id: operation,
    inputs: {},
    network: 'agent' as const,
    requires: [],
  };
  behind.mark(nodeA, 'applying', 'Applying.', run, at(1));
  runStore(database).recordPending(nodeA, run, log as never, [change], at(1));
  expect(behind.forget()).toEqual([nodeA]);

  const network = (phase: string) => ({
    kind: 'run' as const,
    payload: { event: 'network', operation, phase, run },
  });
  report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run } },
      { kind: 'operation', payload: { operation, run, status: 'working' } },
      network('changing'),
      network('checking'),
    ],
  });
  const hold = networkHold(database, nodeA)!;
  expect(hold.phase).toBe('checking');
  expect(advanceBarrier(database, hold, 'passed', 'Passed.', at(3))).toBe(true);
  report({
    extra: [
      {
        kind: 'operation',
        payload: { detail: 'Done.', operation, run, status: 'completed' },
      },
      { kind: 'run', payload: { event: 'ended', run } },
    ],
  });
  expect(networkHold(database, nodeA)).toBeNull();
  // Behind again, catch-up would send what the operator has yet to review.
  expect(behind.get(nodeA)).toBeUndefined();
});
