import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { attemptToContinue, latestAttempt, stagesReleased, stepsInPlace } from './attempts.js';
import type { ProcedureRunIdentity } from './attempts.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore } from './procedures.js';
import type { NewProcedureRun, ProcedureStore } from './procedures.js';
import { releaseStore } from './releases.js';
import { discoveredNeeds, runStore } from './runs.js';

// Attempts, on a real database: docs/procedures.md, "What a rollback covers".

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

let database: Database;
let store: ProcedureStore;
let reporter: ReturnType<typeof nodeReporter>;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-attempts'), 'hub.db'));
  onTestFinished(() => database.close());
  store = procedureStore(database);
  pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report();
});

/** How an operation ended: what its Agent reports of it, or that the Hub holds only its start. */
type End =
  | 'applied'
  | 'held'
  | 'apply-failed'
  | 'check-failed'
  | 'interrupted'
  | 'skipped'
  | 'working';
type Steps = Readonly<Record<string, End>>;

const startRun = (over: Partial<NewProcedureRun> = {}): ProcedureRunIdentity => {
  const identity = newProcedureRunIdentity();
  store.record(
    {
      digest: 'd'.repeat(64),
      from: undefined,
      identity,
      inputs: { version: '2.4.0' },
      onFailure: 'rollback',
      procedure: 'update',
      stages: [{ name: 'server', nodes: [{ node: nodeA, steps: [] }] }],
      ...over,
    },
    at(1),
  );
  return identity;
};

const startRollback = (steps: readonly string[]): ProcedureRunIdentity => {
  const identity = newProcedureRunIdentity();
  const downs = steps.map((name) => ({ action: false, digest: 'a', name }));
  store.recordRollback(
    {
      attempt: latestAttempt(database, 'update')!,
      digest: 'd'.repeat(64),
      identity,
      stages: [{ name: 'server', nodes: [{ downs, left: [], node: nodeA }] }],
    },
    at(1),
  );
  return identity;
};

const working = (run: RunIdentity, operation: string) => ({
  kind: 'operation' as const,
  payload: { operation, run, status: 'working' },
});

function ending(run: RunIdentity, operation: string, end: Exclude<End, 'working'>) {
  const applyStarted = end === 'applied' || end === 'apply-failed';
  const status = { applied: 'completed', held: 'completed', skipped: 'skipped' }[end as 'held'];
  return {
    kind: 'operation' as const,
    payload: {
      detail: end,
      operation,
      run,
      status: status ?? 'failed',
      ...(applyStarted && { applyStarted: true }),
      ...(end === 'interrupted' && { interrupted: true }),
    },
  };
}

/** Sends the first stage of `procedure` to node-a, and reports what became of each operation. */
function send(procedure: ProcedureRunIdentity, formula: 'step' | 'down', steps: Steps) {
  const run = newRunIdentity();
  const operations = Object.keys(steps).map((name): RunOperation => ({
    attended: false,
    barrier: false,
    formula: `procedures.${formula}`,
    formulaVersion: formula === 'step' ? 2 : 1,
    id: `procedures.${formula}:update.server.${name}`,
    inputs: {},
    requires: [],
  }));
  const stage = { run: procedure, stage: 0 };
  runStore(database).recordPending(nodeA, run, reporter.log, operations, at(1), false, [], stage);
  const ids = operations.map(({ id }) => id);
  const accepted = {
    kind: 'run' as const,
    payload: { event: 'accepted', operations: ids, run },
  };
  reporter.report({ extra: [accepted] });
  const settle = (ends: Steps) => {
    for (const [name, end] of Object.entries(ends)) {
      const id = `procedures.${formula}:update.server.${name}`;
      if (end !== 'skipped') {
        reporter.report({ extra: [working(run, id)] });
      }
      if (end !== 'working') {
        reporter.report({ extra: [ending(run, id, end)] });
      }
    }
  };
  settle(steps);
  return { run, settle };
}

const stoppedRun = (steps: Steps) => {
  const run = startRun();
  const sent = send(run, 'step', steps);
  store.stop(run, 'it stopped', at(2));
  return { ...sent, procedure: run };
};
const stoppedRollback = (downs: Steps) => {
  const rollback = startRollback(Object.keys(downs));
  const sent = send(rollback, 'down', downs);
  store.stop(rollback, 'it stopped', at(2));
  return { ...sent, rollback };
};

/** Each step in place, with what is unknown of it. */
const inPlace = () =>
  Object.fromEntries(
    stepsInPlace(database, latestAttempt(database, 'update')!).map(({ step, unknown }) => [
      step,
      unknown ?? 'known',
    ]),
  );

test('a step is in place once a run started its apply, whatever became of it, and not when only its check ran', () => {
  stoppedRun({
    applied: 'applied',
    broken: 'check-failed',
    failed: 'apply-failed',
    held: 'held',
    interrupted: 'interrupted',
    later: 'skipped',
    working: 'working',
  });
  expect(inPlace()).toEqual({
    applied: 'known',
    failed: 'known',
    interrupted: 'apply',
    working: 'apply',
  });
  expect(stepsInPlace(database, latestAttempt(database, 'update')!)[0]).toMatchObject({
    node: nodeA,
    stage: 'server',
    step: 'applied',
  });
});

test('a step that one run applied stays in place when a later run’s check settles it or fails', () => {
  stoppedRun({ install: 'applied', migrate: 'interrupted', restart: 'interrupted' });
  stoppedRun({ install: 'held', migrate: 'held', restart: 'check-failed' });
  // A check that holds also tells that the work was done.
  expect(inPlace()).toEqual({ install: 'known', migrate: 'known', restart: 'apply' });
});

test('a step that every run of the attempt settled by its check is not in place', () => {
  stoppedRun({ install: 'held' });
  stoppedRun({ install: 'held' });
  expect(inPlace()).toEqual({});
});

test('a completed down takes a step out of place, and another apply puts it back', () => {
  stoppedRun({ install: 'applied', migrate: 'applied', restart: 'applied' });
  stoppedRollback({ install: 'applied', migrate: 'apply-failed', restart: 'interrupted' });
  expect(inPlace()).toEqual({ migrate: 'known', restart: 'down' });
  stoppedRollback({ migrate: 'check-failed', restart: 'apply-failed' });
  expect(inPlace()).toEqual({ migrate: 'known', restart: 'known' });
  stoppedRun({ install: 'applied' });
  expect(inPlace()).toEqual({ install: 'known', migrate: 'known', restart: 'known' });
});

test('a late report changes what is in place', () => {
  const { settle } = stoppedRun({ install: 'working', migrate: 'working' });
  expect(inPlace()).toEqual({ install: 'apply', migrate: 'apply' });
  settle({ install: 'held', migrate: 'applied' });
  expect(inPlace()).toEqual({ migrate: 'known' });
});

test('what an earlier attempt left in place is not in place in the next one', () => {
  const first = startRun();
  send(first, 'step', { install: 'applied' });
  store.complete(first, at(2));
  expect(inPlace()).toEqual({ install: 'known' });
  stoppedRun({ migrate: 'applied' });
  expect(inPlace()).toEqual({ migrate: 'known' });
});

test('a run continues the attempt after a run that stopped, and starts a new one after a run that completed', () => {
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  const { procedure: first } = stoppedRun({ install: 'applied' });
  expect(attemptToContinue(database, 'update')).toBe(first);
  expect(attemptToContinue(database, 'other')).toBeUndefined();
  const second = startRun();
  expect(store.get(second)?.attempt).toBe(first);
  store.complete(second, at(3));
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  const third = startRun();
  expect(store.get(third)?.attempt).toBe(third);
});

test('a run continues the attempt after a rollback that stopped, also when that followed a completed run', () => {
  const first = startRun();
  send(first, 'step', { install: 'applied' });
  store.complete(first, at(2));
  stoppedRollback({ install: 'apply-failed' });
  expect(attemptToContinue(database, 'update')).toBe(first);
  expect(store.get(startRun())?.attempt).toBe(first);
});

test('a run starts a new attempt after a rollback that completed', () => {
  stoppedRun({ install: 'applied' });
  const rollback = startRollback(['install']);
  send(rollback, 'down', { install: 'applied' });
  store.complete(rollback, at(3));
  expect(attemptToContinue(database, 'update')).toBeUndefined();
});

test('the late report that settles the last down of a stopped rollback ends the attempt and deletes its input values', () => {
  const { procedure } = stoppedRun({ install: 'applied', keep: 'applied', migrate: 'applied' });
  const { settle } = stoppedRollback({ install: 'working', migrate: 'working' });
  settle({ migrate: 'applied' });
  expect(attemptToContinue(database, 'update')).toBe(procedure);
  expect(store.sealedInputs(procedure)).toBeDefined();
  settle({ install: 'applied' });
  // The step that declares no down stays, and does not keep the attempt open.
  expect(inPlace()).toEqual({ keep: 'known' });
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  expect(store.sealedInputs(procedure)).toBeUndefined();
});

test('the input values are kept when a run ends, replaced by the next run, and deleted by a new attempt', () => {
  const version = (run: ProcedureRunIdentity) => store.sealedInputs(run)?.get('version');
  const first = startRun();
  store.stop(first, 'it stopped', at(2));
  expect(version(first)).toBe('2.4.0');
  const second = startRun({ inputs: { version: '2.5.0' } });
  expect(version(second)).toBe('2.5.0');
  expect(version(first)).toBe('2.5.0');
  store.complete(second, at(3));
  expect(version(second)).toBe('2.5.0');
  const other = startRun({ procedure: 'other' });
  expect(version(second)).toBe('2.5.0');
  const third = startRun({ inputs: { version: '2.6.0' } });
  expect(version(second)).toBeUndefined();
  expect(version(third)).toBe('2.6.0');
  expect(version(other)).toBe('2.4.0');
});

test('the input values stay while a rollback runs or stops, and go when it completes', () => {
  const { procedure } = stoppedRun({ install: 'applied' });
  stoppedRollback({ install: 'apply-failed' });
  expect(store.sealedInputs(procedure)).toBeDefined();
  const rollback = startRollback(['install']);
  send(rollback, 'down', { install: 'applied' });
  expect(store.sealedInputs(rollback)).toEqual(new Map([['version', '2.4.0']]));
  store.complete(rollback, at(4));
  expect(store.sealedInputs(procedure)).toBeUndefined();
});

test('a rollback is recorded beside its runs, with its stages in order, its downs and what it leaves', () => {
  const run = startRun({ inputs: { 'api-token': 'plain-words-9317' } });
  store.stop(run, 'it stopped', at(2));
  const identity = newProcedureRunIdentity();
  const stages = [
    { name: 'clients', nodes: [{ downs: [], left: [{ why: 'released' as const }], node: nodeB }] },
    {
      name: 'server',
      nodes: [
        {
          downs: [
            { action: true, digest: 'a', name: 'migrate', unknown: 'apply' as const },
            { action: false, digest: 'b', name: 'install' },
          ],
          left: [{ name: 'snapshot', why: 'no-down' as const }],
          node: nodeA,
        },
      ],
    },
  ];
  store.recordRollback(
    {
      attempt: run,
      digest: 'e'.repeat(64),
      identity,
      stages: [{ ...stages[0]!, rollout: true }, stages[1]!],
    },
    at(3),
  );
  const [clients, server] = stages;
  expect(store.getRollback(identity)).toEqual({
    attempt: run,
    digest: 'e'.repeat(64),
    endedAt: undefined,
    identity,
    inputs: store.get(run)?.inputs,
    procedure: 'update',
    reason: undefined,
    stages: [
      {
        name: 'clients',
        nodes: [{ ...clients!.nodes[0], run: undefined }],
        rollout: true,
        state: 'pending',
      },
      { name: 'server', nodes: [{ ...server!.nodes[0], run: undefined }], state: 'pending' },
    ],
    startedAt: at(3),
    state: 'running',
  });
  expect(store.running()).toEqual([identity]);
  // Only a Node that the rollback has a down for takes part in it.
  expect(store.busy(nodeA)).toBe('update');
  expect(store.busy(nodeB)).toBeUndefined();
  // The latest run is still the latest run.
  expect(store.get(identity)).toBeUndefined();
  expect(store.getRollback(run)).toBeUndefined();
  expect(store.latest('update')?.identity).toBe(run);
  expect(store.list().map((each) => each.identity)).toEqual([run]);
  expect(store.latestRollback('update')?.identity).toBe(identity);
  store.advance(identity, 0, 'completed');
  store.stop(identity, 'a down failed', at(4));
  expect(store.getRollback(identity)).toMatchObject({
    reason: 'a down failed',
    stages: [{ state: 'completed' }, { state: 'stopped' }],
    state: 'stopped',
  });
  startRun();
  expect(store.latestRollback('update')).toBeUndefined();
});

test('a rollback of an attempt that the Hub holds no run of is refused', () => {
  const attempt = newProcedureRunIdentity();
  expect(() =>
    store.recordRollback(
      { attempt, digest: 'd'.repeat(64), identity: newProcedureRunIdentity(), stages: [] },
      at(1),
    ),
  ).toThrow('holds no run');
});

test('a down’s need for sudo is no need of the Node', () => {
  stoppedRun({ install: 'applied' });
  const { run } = stoppedRollback({ install: 'working' });
  const operation = 'procedures.down:update.server.install';
  reporter.report({
    extra: [
      {
        kind: 'operation',
        payload: { detail: 'x', operation, reason: 'needs-sudo', run, status: 'failed' },
      },
    ],
  });
  expect(discoveredNeeds(database, nodeA).size).toBe(0);
});

test('a rollout stage that a run of the attempt released is named with its Nodes', () => {
  const clients = { nodes: [{ node: nodeA, steps: [] }], rollout: true };
  const stages = [
    { ...clients, name: 'clients' },
    { ...clients, name: 'rest' },
  ];
  const run = startRun({ stages });
  releaseStore(database).replace({ procedure: 'update', stage: 'clients' }, [], run, at(2));
  expect(stagesReleased(database, run)).toEqual([{ nodes: [nodeA], stage: 'clients' }]);
  store.complete(run, at(3));
  expect(stagesReleased(database, startRun({ stages }))).toEqual([]);
});
