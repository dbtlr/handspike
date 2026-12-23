import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { backUpDatabase, scanFolder } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { failedNetworkChange } from '../network/fixture.js';
import { behindStore } from './behind.js';
import { advanceBarrier, clearBarrier, networkHold } from './network-hold.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore, runsToEnd } from './procedures.js';
import type { NewProcedureRun, ProcedureStore } from './procedures.js';
import { discoveredNeeds, runStore } from './runs.js';

// The Hub's record of procedure runs, on a real database.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

let folder = '';
let database: Database;
let store: ProcedureStore;
let reporter: ReturnType<typeof nodeReporter>;

beforeEach(() => {
  folder = makeScratchDirectory('hub-procedures');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(() => database.close());
  store = procedureStore(database);
  pairForTest(database, nodeA, at(0));
  pairForTest(database, nodeB, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report();
});

const newRun = (over: Partial<NewProcedureRun> = {}): NewProcedureRun => ({
  digest: 'd'.repeat(64),
  from: undefined,
  identity: newProcedureRunIdentity(),
  inputs: { version: '2.4.0' },
  onFailure: 'stop',
  procedure: 'update',
  stages: [
    {
      name: 'server',
      nodes: [{ node: nodeA, steps: [{ action: false, digest: 'a', name: 'install' }] }],
    },
    {
      name: 'clients',
      nodes: [{ node: nodeB, steps: [{ action: true, digest: 'b', name: 'go' }] }],
    },
  ],
  ...over,
});

const step: RunOperation = {
  attended: false,
  barrier: false,
  formula: 'procedures.step',
  formulaVersion: 2,
  id: 'procedures.step:update.server.install',
  inputs: {},
  requires: [],
};

// Records a run of `procedure`'s first stage on node-a, as the push does.
function sent(procedure: NewProcedureRun, operation = step): RunIdentity {
  const run = newRunIdentity();
  runStore(database).recordPending(nodeA, run, reporter.log, [operation], at(1), false, [], {
    run: procedure.identity,
    stage: 0,
  });
  return run;
}

const accepted = (run: RunIdentity) => ({
  kind: 'run' as const,
  payload: { event: 'accepted', operations: [step.id], run },
});
const working = (run: RunIdentity) => ({
  kind: 'operation' as const,
  payload: { operation: step.id, run, status: 'working' },
});
const failed = (run: RunIdentity) => ({
  kind: 'operation' as const,
  payload: { detail: 'x', operation: step.id, reason: 'needs-sudo', run, status: 'failed' },
});
const ended = (run: RunIdentity) => ({ kind: 'run' as const, payload: { event: 'ended', run } });

test('a procedure run is recorded with its stages, their Nodes and steps, before any of it runs', () => {
  const run = newRun();
  store.record(run, at(1));
  expect(store.get(run.identity)).toEqual({
    attempt: run.identity,
    digest: run.digest,
    earlier: [],
    endedAt: undefined,
    from: undefined,
    identity: run.identity,
    inputs: { version: '2.4.0' },
    machines: [],
    onFailure: 'stop',
    onFailureGiven: false,
    order: [],
    procedure: 'update',
    reason: undefined,
    stages: [
      { name: 'server', nodes: [{ ...run.stages[0]!.nodes[0], run: undefined }], state: 'pending' },
      {
        name: 'clients',
        nodes: [{ ...run.stages[1]!.nodes[0], run: undefined }],
        state: 'pending',
      },
    ],
    startedAt: at(1),
    state: 'running',
  });
  expect(store.running()).toEqual([run.identity]);
});

test('each stage advances, and the run that a stage sent a Node is the last one recorded', () => {
  const run = newRun();
  store.record(run, at(1));
  store.advance(run.identity, 0, 'waiting');
  store.advance(run.identity, 0, 'running');
  sent(run);
  const last = sent(run);
  expect(store.get(run.identity)?.stages[0]).toMatchObject({
    nodes: [{ node: nodeA, run: last }],
    state: 'running',
  });
  store.advance(run.identity, 0, 'completed');
  store.complete(run.identity, at(5));
  expect(store.get(run.identity)).toMatchObject({ endedAt: at(5), state: 'completed' });
  expect(store.running()).toEqual([]);
});

test('a stop records why and the stage it stopped at, and a later stop changes nothing', () => {
  const run = newRun();
  store.record(run, at(1));
  store.advance(run.identity, 0, 'waiting');
  store.stop(run.identity, 'node-a was away.', at(4));
  store.stop(run.identity, 'another reason', at(9));
  expect(store.get(run.identity)).toMatchObject({
    endedAt: at(4),
    reason: 'node-a was away.',
    stages: [{ state: 'stopped' }, { state: 'pending' }],
    state: 'stopped',
  });
});

test('the latest run of each procedure is listed by name', () => {
  store.record(newRun(), at(1));
  const latest = newRun();
  const backup = newRun({ procedure: 'backup' });
  store.record(latest, at(2));
  store.record(backup, at(3));
  expect(store.latest('update')?.identity).toBe(latest.identity);
  expect(store.latest('none')).toBeUndefined();
  expect(store.list().map(({ identity }) => identity)).toEqual([backup.identity, latest.identity]);
});

test('an input value is kept redacted, and its true value only encrypted', () => {
  const run = newRun({ inputs: { 'api-token': 'plain-words-9317', version: '2.4.0' } });
  store.record(run, at(1));
  expect(store.get(run.identity)?.inputs).toEqual({
    'api-token': expect.stringMatching(/^<redacted [0-9a-f]{8}>$/u),
    version: '2.4.0',
  });
  expect(store.sealedInputs(run.identity)).toEqual(new Map(Object.entries(run.inputs)));
  backUpDatabase(database, join(folder, 'copy.db'));
  const scan = scanFolder(folder, 'plain-words-9317');
  expect(scan.scanned).toContain('copy.db');
  expect(scan.holding).toEqual([]);
});

test('a Node is busy in a procedure that still runs, in any of its stages', () => {
  const run = newRun();
  store.record(run, at(1));
  expect(store.busy(nodeA)).toBe('update');
  expect(store.busy(nodeB)).toBe('update');
  store.stop(run.identity, 'x', at(2));
  expect(store.busy(nodeA)).toBeUndefined();
});

test('a run that a procedure sent is unsettled until the Hub holds its end', () => {
  const run = newRun();
  store.record(run, at(1));
  const first = sent(run);
  expect(store.unsettled(nodeA)).toBe(first);
  expect(store.unsettled(nodeB)).toBeUndefined();
  reporter.report({ extra: [accepted(first), working(first)] });
  expect(store.unsettled(nodeA)).toBe(first);
  reporter.report({ extra: [failed(first), ended(first)] });
  expect(store.unsettled(nodeA)).toBeUndefined();
  const refused = sent(run);
  runStore(database).recordRefused(refused, 'x', 'x', at(3));
  expect(store.unsettled(nodeA)).toBeUndefined();
});

test('the Hub names a run it gave up on for the Node to end until the Node has', () => {
  const toEnd = runsToEnd(database);
  const run = newRun();
  store.record(run, at(1));
  const first = sent(run);
  reporter.report({ extra: [accepted(first), working(first)] });
  expect(toEnd(nodeA)).toEqual([]);
  // The Hub heard from the Node after it last looked, so the Node is not away.
  expect(store.giveUp(first, at(-5), at(5))).toBe(false);
  expect(store.giveUp(first, at(0), at(5))).toBe(true);
  reporter.report();
  expect(toEnd(nodeA)).toEqual([first]);
  expect(toEnd(nodeB)).toEqual([]);
  expect(store.givenUp(first)).toBe(true);
  reporter.report({ extra: [failed(first), ended(first)] });
  expect(toEnd(nodeA)).toEqual([]);
});

test('a stop gives up on every run of the procedure that has not ended', () => {
  const start = () => {
    const run = newRun();
    store.record(run, at(1));
    return run;
  };
  const [stopped, left] = [start(), start()];
  const done = sent(stopped);
  reporter.report({ extra: [accepted(done), failed(done), ended(done)] });
  const working1 = sent(stopped);
  reporter.report({ extra: [accepted(working1), working(working1)] });
  const unanswered = sent(stopped);
  runStore(database).recordUnanswered(unanswered, at(2));
  const pending = sent(stopped);
  const other = sent(left);
  store.stop(stopped.identity, 'x', at(3));
  expect(runsToEnd(database)(nodeA)).toEqual([working1, unanswered, pending]);
  expect(store.givenUp(done)).toBe(false);
  expect(store.givenUp(other)).toBe(false);
});

test('the Hub gives up on no run that has ended', () => {
  const run = newRun();
  store.record(run, at(1));
  const first = sent(run);
  reporter.report({ extra: [accepted(first), failed(first), ended(first)] });
  expect(store.giveUp(first, at(0), at(5))).toBe(false);
});

test('a procedure’s run leaves the Node’s apply alone: its end starts no wait, and its need for sudo is no need of the Node', () => {
  const run = newRun();
  store.record(run, at(1));
  const first = sent(run);
  reporter.report({ extra: [accepted(first), working(first), failed(first), ended(first)] });
  expect(runStore(database).lastEnded(nodeA)).toBeUndefined();
  expect(discoveredNeeds(database, nodeA).size).toBe(0);
});

test('a rollout stage’s run carries the Node’s configuration: its end starts the wait, and its need for sudo is the Node’s', () => {
  const run = newRun();
  const [first, ...rest] = run.stages;
  store.record({ ...run, stages: [{ ...first!, rollout: true }, ...rest] }, at(1));
  const id = 'scripts.step:tool.install';
  const part = sent(run, { ...step, formula: 'scripts.step', id });
  const report = (status: string, more = {}) => ({
    kind: 'operation' as const,
    payload: { detail: 'it', operation: id, run: part, status, ...more },
  });
  reporter.report({
    extra: [accepted(part), report('failed', { reason: 'needs-sudo' }), ended(part)],
  });
  expect(runStore(database).lastEnded(nodeA)).toMatchObject({ lacking: 1, run: part });
  expect([...discoveredNeeds(database, nodeA)]).toEqual([[id, 'scripts.step']]);
});

test('a stage records what it lists, a Node’s planned part and a Node it went on without', () => {
  const run = newRun();
  const listed = [{ name: 'file ~/tool', text: 'a'.repeat(64), thing: 'files.file:~/tool' }];
  const nodes = [nodeA, nodeB].map((node) => ({ listed, node, steps: [] }));
  store.record({ ...run, stages: [{ name: 'clients', nodes, rollout: true }] }, at(1));
  const part = { problems: [{ detail: 'it waits', name: 'file ~/tool' }], sends: false };
  store.planned(run.identity, 0, nodeA, part);
  store.miss(run.identity, 0, nodeB, 'behind');
  expect(store.get(run.identity)?.stages).toEqual([
    {
      name: 'clients',
      nodes: [
        { listed, node: nodeA, part, run: undefined, steps: [] },
        { listed, missed: 'behind', node: nodeB, run: undefined, steps: [] },
      ],
      rollout: true,
      state: 'pending',
    },
  ]);
});

test('a network change in a procedure holds the Node without marking it behind', () => {
  const run = newRun();
  store.record(run, at(1));
  const change = { ...step, attended: true, barrier: true, network: 'agent' as const };
  const first = sent(run, change);
  const phase = (name: string) => ({
    kind: 'run' as const,
    payload: { event: 'network', operation: step.id, phase: name, run: first },
  });
  reporter.report({
    extra: [accepted(first), working(first), phase('changing'), phase('checking')],
  });
  expect(networkHold(database, nodeA)).toMatchObject({ phase: 'checking', run: first });
  expect(behindStore(database).get(nodeA)).toBeUndefined();
  const hold = networkHold(database, nodeA)!;
  expect(advanceBarrier(database, hold, 'passed', 'Checks passed.', at(3))).toBe(true);
  expect(clearBarrier(database, networkHold(database, nodeA)!, at(4))).toBe(true);
  expect(behindStore(database).get(nodeA)).toBeUndefined();
});

test('a network change of an apply still marks the Node behind', () => {
  failedNetworkChange(database, nodeB, at(2));
  expect(behindStore(database).get(nodeB)).toMatchObject({ reason: 'held' });
});
