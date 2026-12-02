import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hubRunStore } from './hub-runs.js';
import type { HubOperation, HubRunStore } from './hub-runs.js';
import { openDatabase } from './open.js';

// The record of each run the Hub carries out itself (ADR-0044's section on such runs), on a real
// database.

let database: Database;
let runs: HubRunStore;

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 2, 12) + offsetMs).toISOString();

const operation = (id: string, requires: string[] = []): HubOperation => ({
  account: 'root',
  attended: true,
  barrier: false,
  formula: 'access.account',
  formulaVersion: 1,
  login: 'bootstrap',
  operation: id,
  requires,
});

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-runs-'), 'hub.db'));
  runs = hubRunStore(database);
});

test('a run is recorded with every operation pending, in its order, before anything starts', () => {
  const run = newRunIdentity();
  runs.record(nodeA, run, [operation('one'), operation('two', ['one'])], t(0));
  const recorded = runs.get(run);
  expect(recorded?.node).toBe(nodeA);
  expect(recorded?.recordedAt).toBe(t(0));
  expect(recorded?.endedAt).toBeUndefined();
  expect(recorded?.operations.map((each) => [each.operation, each.status, each.requires])).toEqual([
    ['one', 'pending', []],
    ['two', 'pending', ['one']],
  ]);
  expect(recorded?.operations[0]).toMatchObject({ account: 'root', login: 'bootstrap' });
});

test('an operation goes working, then ends with its detail at the Hub time', () => {
  const run = newRunIdentity();
  runs.record(nodeA, run, [operation('one')], t(0));
  runs.working(run, 'one', t(1));
  expect(runs.get(run)?.operations[0]).toMatchObject({ detail: undefined, status: 'working' });
  runs.decided(run, 'one', 'completed', 'created the account', t(2));
  runs.end(run, t(3));
  const recorded = runs.get(run);
  expect(recorded?.operations[0]).toMatchObject({
    detail: 'created the account',
    status: 'completed',
    statusAt: t(2),
  });
  expect(recorded?.endedAt).toBe(t(3));
});

test('a run cannot end while an operation is undecided', () => {
  const run = newRunIdentity();
  runs.record(nodeA, run, [operation('one')], t(0));
  expect(() => runs.end(run, t(1))).toThrow();
});

test('the next run on a Node ends a stopped one: working fails, the rest is skipped', () => {
  const stopped = newRunIdentity();
  runs.record(nodeA, stopped, [operation('one'), operation('two'), operation('three')], t(0));
  runs.working(stopped, 'one', t(1));
  runs.decided(stopped, 'one', 'completed', 'done', t(2));
  runs.working(stopped, 'two', t(3));
  const other = newRunIdentity();
  runs.record(nodeB, other, [operation('one')], t(4));

  expect(runs.endStopped(nodeA, t(5))).toEqual([stopped]);
  const recorded = runs.get(stopped);
  expect(recorded?.endedAt).toBe(t(5));
  expect(recorded?.operations.map((each) => [each.status, each.outcomeUnknown])).toEqual([
    ['completed', false],
    ['failed', false],
    ['skipped', false],
  ]);
  expect(recorded?.operations[1]?.detail).toMatch(/stopped while it was working/u);
  expect(recorded?.operations[2]?.detail).toMatch(/stopped/u);
  // Another Node's run is left alone.
  expect(runs.get(other)?.endedAt).toBeUndefined();
  expect(runs.endStopped(nodeA, t(6))).toEqual([]);
});

test("a Node's runs list in the order the Hub recorded them", () => {
  const first = newRunIdentity();
  const second = newRunIdentity();
  runs.record(nodeA, first, [operation('one')], t(5));
  runs.record(nodeA, second, [operation('one')], t(1));
  expect(runs.list(nodeA).map((each) => each.run)).toEqual([first, second]);
  expect(runs.list(nodeB)).toEqual([]);
});
