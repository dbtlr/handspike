import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newAttemptIdentity, newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { failedNetworkChange } from '../network/fixture.js';
import { readyNode, stoppedRun } from '../procedures/fixture.js';
import { readActivity } from './activity.js';
import type { ActivityRecord } from './activity.js';
import { behindStore } from './behind.js';
import { nodeCredentials } from './credentials.js';
import { networkHold } from './network-hold.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore } from './procedures.js';
import { discoveredNeeds, runStore } from './runs.js';
import { driftStore } from './stores.js';
import { updateStore } from './updates.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');

let database: Database;
let agent: ReturnType<typeof readyNode>;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-set-aside'), 'hub.db'));
  onTestFinished(() => database.close());
  agent = readyNode(database, nodeA);
  readyNode(database, nodeB);
});

const operation = (id: string): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'scripts.step',
  formulaVersion: 1,
  id: `scripts.step:${id}`,
  inputs: {},
  requires: [],
});
function push(...ids: string[]) {
  const run = newRunIdentity();
  runStore(database).recordPending(nodeA, run, agent.log, ids.map(operation), at(1));
  return run;
}
const pairing = (): ActivityRecord[] =>
  readActivity(database, nodeA, 100).filter(({ subject }) => subject === 'pairing');

test.each([
  ['replaced', (): unknown => pairForTest(database, nodeA, at(5))],
  ['revoked', (): unknown => nodeCredentials(database).revoke(nodeA, at(5))],
] as const)('a Node that is %s is owed nothing, and its activity says so', (event, end) => {
  for (const node of [nodeA, nodeB]) {
    behindStore(database).mark(node, 'unreached', 'It was away.', undefined, at(2));
  }
  end();
  expect(behindStore(database).get(nodeA)).toBeUndefined();
  expect(behindStore(database).get(nodeB)).toBeDefined();
  expect(pairing()).toEqual([
    expect.objectContaining({
      event,
      reason: expect.stringContaining('node-a is no longer behind'),
      source: 'operator',
    }),
  ]);
});

test('an unanswered run is withdrawn, and an accepted one is lost with the outcome of its work unknown', () => {
  const runs = runStore(database);
  const accepted = push('done', 'working', 'waiting');
  const payload = (id: string, status: string) => ({
    kind: 'operation' as const,
    payload: {
      operation: `scripts.step:${id}`,
      run: accepted,
      status,
      ...(status === 'completed' && { detail: 'apply exited 0' }),
    },
  });
  const operations = ['done', 'working', 'waiting'].map((id) => `scripts.step:${id}`);
  agent.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations, run: accepted } },
      payload('done', 'working'),
      payload('done', 'completed'),
      payload('working', 'working'),
    ],
  });
  const unanswered = push('never');
  runs.recordUnanswered(unanswered, at(3));
  pairForTest(database, nodeA, at(5));

  expect(runs.get(accepted)).toMatchObject({
    operations: [
      { outcomeUnknown: false, status: 'completed' },
      { outcomeUnknown: true, status: 'failed' },
      { outcomeUnknown: false, status: 'skipped' },
    ],
    outcome: 'lost',
  });
  expect(runs.get(unanswered)).toMatchObject({
    operations: [{ outcomeUnknown: false, status: 'skipped' }],
    outcome: 'withdrawn',
  });
  expect(runs.inProgress(nodeA)).toBeUndefined();
  expect(pairing()[0]?.reason).toContain(`Set aside ${accepted}, ${unanswered}`);
  // The same machine's Agent can still report what it had accepted, in the log it goes on with.
  const { answer } = agent.report({
    extra: [
      {
        kind: 'run',
        payload: { event: 'accepted', operations: ['scripts.step:never'], run: unanswered },
      },
    ],
  });
  expect(answer).toMatchObject({ outcome: 'recorded' });
  expect(runs.get(unanswered)?.outcome).toBe('withdrawn');
});

test('a procedure stops with a reason, and only one that has work for the Node', () => {
  const store = procedureStore(database);
  const start = (procedure: string, node: typeof nodeA) => {
    const identity = newProcedureRunIdentity();
    store.record(
      {
        digest: 'd'.repeat(64),
        from: undefined,
        identity,
        inputs: {},
        onFailure: 'rollback',
        procedure,
        stages: [{ name: 'only', nodes: [{ node, steps: [] }] }],
      },
      at(1),
    );
    return identity;
  };
  const [mine, other] = [start('mine', nodeA), start('other', nodeB)];
  const revoked = nodeCredentials(database).revoke(nodeA, at(5));
  expect(revoked).toMatchObject({ setAside: { stopped: ['mine'] } });
  expect(store.get(mine)).toMatchObject({
    reason: 'node-a was revoked while the procedure ran.',
    state: 'stopped',
  });
  expect(store.running()).toEqual([other]);
});

test('an attempt is kept with its work, and named', () => {
  const run = stoppedRun(database, nodeA, agent, { applied: ['install'], stage: 'server' });
  expect(nodeCredentials(database).revoke(nodeA, at(5))).toMatchObject({
    setAside: { kept: ['update'] },
  });
  expect(procedureStore(database).get(run)?.state).toBe('stopped');
  expect(pairing()[0]?.reason).toContain('Kept what these procedures did on node-a: update.');
  // A run that starts a new attempt asks nothing, as after a procedure that completed.
  expect(pairing()[0]?.reason).toContain(
    'A rollback, or a run that continues a stopped attempt, asks whether node-a is still the same machine.',
  );
});

test('a network hold is dropped, and one the Agent names just after is taken up', () => {
  failedNetworkChange(database, nodeA, at(1));
  const { operation: held, run } = networkHold(database, nodeA)!;
  pairForTest(database, nodeA, at(5));
  expect(networkHold(database, nodeA)).toBeNull();
  nodeReporter(database, nodeA, () => at(6)).report({ networkHold: { operation: held, run } });
  expect(networkHold(database, nodeA)).toMatchObject({ operation: held, phase: 'failed', run });
});

test('what was learned of the earlier machine holds nothing back from the next', () => {
  const updates = updateStore(database);
  const attempt = newAttemptIdentity();
  updates.startStep(nodeA, '0.4.0', 1, attempt, 'schedule', at(1));
  updates.endStep(nodeA, 'failed', 'It failed.', 'operator', at(2));
  updates.recordTarget(nodeA, 'darwin-arm64', 'report', at(2));
  const run = push('needs-root');
  const operations = ['scripts.step:needs-root'];
  agent.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations, run } },
      {
        kind: 'operation',
        payload: {
          detail: 'sudo asked for a password',
          operation: operations[0]!,
          reason: 'needs-sudo',
          run,
          status: 'failed',
        },
      },
      { kind: 'run', payload: { event: 'ended', run } },
    ],
  });
  expect(discoveredNeeds(database, nodeA).size).toBe(1);
  pairForTest(database, nodeA, at(5));
  expect(updates.get(nodeA)).toBeUndefined();
  expect(updates.target(nodeA)).toBeUndefined();
  expect(updates.attempts(nodeA)).toHaveLength(1);
  expect(discoveredNeeds(database, nodeA).size).toBe(0);
});

test('drift of the earlier machine goes with its log, and stays with an Agent that keeps its own', () => {
  agent.report({
    drift: {
      checkedAt: at(1),
      omitted: 0,
      things: [
        {
          detail: 'it changed',
          formula: 'files.file',
          formulaVersion: 4,
          outcome: 'drifted',
          since: at(1),
          thing: 'files.file:~/.zshrc',
        },
      ],
    },
  });
  pairForTest(database, nodeA, at(5));
  agent.report();
  expect(driftStore(database).get(nodeA)?.things).toHaveLength(1);
  readyNode(database, nodeA);
  expect(driftStore(database).get(nodeA)).toBeUndefined();
});

test('a first pairing sets nothing aside and records nothing', () => {
  const nodeC = nodeIdentitySchema.parse('node-c');
  pairForTest(database, nodeC, at(5));
  expect(readActivity(database, nodeC)).toEqual([]);
});
