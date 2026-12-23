import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { readActivity } from './activity.js';
import { behindStore } from './behind.js';
import { advanceBarrier, clearBarrier, networkHold } from './network-hold.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { runStore } from './runs.js';

const node = nodeIdentitySchema.parse('node-a');
const operation = 'scripts.step:route';
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-network-hold'), 'hub.db'));
  pairForTest(database, node, at(0));
});

afterEach(() => database.close());

const held = () => networkHold(database, node);
const events = () =>
  readActivity(database, node, 50)
    .filter(({ subject }) => subject === 'network:recovery')
    .map(({ event }) => event);

/** Clears the hold as a fresh check and a fresh approval do. */
function clear() {
  const proof = { connection: 'connection', id: crypto.randomUUID() };
  expect(advanceBarrier(database, held()!, 'verified', 'Verified.', at(3), proof)).toBe(true);
  expect(clearBarrier(database, held()!, at(4))).toBe(true);
}

test('the Hub takes up a hold of a run it never sent once, and owes the Node nothing for it', () => {
  const reporter = nodeReporter(database, node);
  const run = newRunIdentity();
  reporter.report({ networkHold: { operation, run } });
  reporter.report({ networkHold: { operation, run } });
  expect(held()).toMatchObject({ checks: 'agent', operation, phase: 'failed', run });
  expect(held()?.detail).toContain('this Hub did not record');
  expect(events()).toEqual(['held']);
  // Behind, the Node would get later edits that no one applied.
  expect(behindStore(database).get(node)).toBeUndefined();
  // A report that names no hold ends none.
  reporter.report();
  expect(held()).not.toBeNull();
});

// Clears the hold of a run at at(4), then has a report that names it recorded at `time`.
function reportAfterClear(time: string) {
  let now = at(0);
  const reporter = nodeReporter(database, node, () => now);
  const run = newRunIdentity();
  reporter.report({ networkHold: { operation, run } });
  clear();
  now = time;
  reporter.report({ networkHold: { operation, run } });
  return { run };
}

test.each([4, 60_004])(
  'a report from before a release, recorded %d ms into the test, does not bring the hold back',
  (offset) => {
    reportAfterClear(at(offset));
    expect(held()).toBeNull();
  },
);

test('an Agent that still names a hold a minute after its release holds, in the same process too', () => {
  const { run } = reportAfterClear(at(60_005));
  expect(held()).toMatchObject({ operation, phase: 'failed', run });
});

test('a release recorded in the future, before the clock was set back, hides no hold', () => {
  const { run } = reportAfterClear(at(3));
  expect(held()).toMatchObject({ operation, phase: 'failed', run });
});

test('a release hides no other hold of the same run', () => {
  const reporter = nodeReporter(database, node, () => at(5));
  const run = newRunIdentity();
  reporter.report({ networkHold: { operation, run } });
  clear();
  reporter.report({ networkHold: { operation: 'scripts.step:other', run } });
  expect(held()).toMatchObject({ operation: 'scripts.step:other' });
});

test('the hold the Agent names takes the place of another that a restored Hub still has', () => {
  const reporter = nodeReporter(database, node);
  reporter.report({ networkHold: { operation, run: newRunIdentity() } });
  const proof = { connection: 'connection', id: crypto.randomUUID() };
  advanceBarrier(database, held()!, 'verified', 'Verified.', at(3), proof);
  const run = newRunIdentity();
  reporter.report({ networkHold: { operation, run } });
  // The checks were for the other change, so they are done again.
  expect(held()).toMatchObject({ phase: 'failed', proof: null, run });
  expect(events()).toEqual(['held', 'hold-changed', 'hold-changed']);
});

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

test('a run whose push got no answer hides no hold of another run, and hides its own', () => {
  const reporter = nodeReporter(database, node);
  reporter.report();
  const unanswered = newRunIdentity();
  const runs = runStore(database);
  runs.recordPending(node, unanswered, reporter.log, [change], at(1));
  const run = newRunIdentity();
  // While its push is under way, the Agent may be taking the run.
  reporter.report({ networkHold: { operation, run } });
  expect(held()).toBeNull();
  runs.recordUnanswered(unanswered, at(2));
  // Its own entries bring its hold, once the Hub hears that the Agent took it.
  reporter.report({ networkHold: { operation, run: unanswered } });
  expect(held()).toBeNull();
  reporter.report({ networkHold: { operation, run } });
  expect(held()).toMatchObject({ operation, phase: 'failed', run });
});

test('while a run is in progress its entries bring the hold, not the report that names it', () => {
  const reporter = nodeReporter(database, node);
  reporter.report();
  const run = newRunIdentity();
  runStore(database).recordPending(node, run, reporter.log, [change], at(1));
  reporter.report({ networkHold: { operation, run } });
  expect(held()).toBeNull();
  reporter.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run } },
      { kind: 'operation', payload: { operation, run, status: 'working' } },
      { kind: 'run', payload: { event: 'network', operation, phase: 'changing', run } },
    ],
    networkHold: { operation, run },
  });
  expect(held()).toMatchObject({ phase: 'changing' });
});
