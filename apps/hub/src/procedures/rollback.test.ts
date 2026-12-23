import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { runPushSchema } from '@handspike/api/run.js';
import type { RunPush } from '@handspike/api/run.js';
import type { FailureChoice } from '@handspike/engine/fleet/procedures.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { at } from '../apply/fixture.js';
import { holdStalePending } from '../apply/push-lock.js';
import { readActivity } from '../database/activity.js';
import { attemptToContinue, stepsInPlace } from '../database/attempts.js';
import { openDatabase } from '../database/open.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type { ProcedureRunIdentity } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { failedNetworkChange } from '../network/fixture.js';
import { observedFiles, toolRecipe, allFormulas } from '../rollouts/fixture.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { procedureCheckout, readyNode } from './fixture.js';
import { composeProcedure, planProcedure } from './plan.js';
import { describeRollbackPlan, planRollback } from './rollback-plan.js';
import { describeRollback, rollbackStatus } from './rollback-status.js';
import { approvedSteps, rollbackStages } from './rollback.js';
import { procedureRunner } from './runner.js';
import type { ProcedureRunner } from './runner.js';

// The rollback that a failed step starts: docs/procedures.md, "When a failed step rolls back" and
// "What stops a rollback", over a real database with scripted Agents. A test ends an Agent's work by
// reporting for it.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const file = 'fleet/procedures/update.yaml';
const limitMs = 600_000;

const hosts = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [client]\n',
  'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client]\n',
};
const server = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: snapshot, apply: snapshot}
      - name: install
        inputs: {VERSION: "\${version}"}
        check: test -f installed || exit 1
        apply: touch installed
        down: rm installed
      - {name: migrate, apply: migrate, down: unmigrate}
`;
const clients = `  - name: clients
    on: {tag: client}
    steps:
      - {name: stop, apply: stop, down: start}
      - {name: update, inputs: {PORT: "\${port}"}, apply: update, down: downgrade}
`;
/** `server` on node-a, then `clients` on both Nodes. */
const twoStages = server + clients;

let folder = '';
let database: Database;
let tick = 0;
let waited = 0;
let looks = 0;
let agents: Map<NodeIdentity, ReturnType<typeof readyNode>>;
let offline: Set<NodeIdentity>;
let refuses: Set<NodeIdentity>;
let pushes: { readonly node: NodeIdentity; readonly push: RunPush }[];
let runner: ProcedureRunner;

const poll = <T>(read: () => T) => expect.poll(read, { interval: 2, timeout: 5000 });
const now = () => {
  tick += 10;
  return at(tick);
};

beforeEach(() => {
  folder = makeScratchDirectory('hub-procedure-rollback');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(async () => {
    await runner?.stop();
    database.close();
  });
  tick = 0;
  waited = 0;
  looks = 0;
  offline = new Set();
  refuses = new Set();
  pushes = [];
  agents = new Map(
    [nodeA, nodeB].map((node) => [
      node,
      readyNode(database, node, { formulas: allFormulas, now, version }),
    ]),
  );
});

const calls = scriptedCalls({
  answer: ({ body, name, node }) => {
    if (refuses.has(node) || name !== 'run') {
      return { body: { code: 'too_many_runs' }, kind: 'answer', status: 503 };
    }
    const push = runPushSchema.parse(body);
    pushes.push({ node, push });
    const operations = push.operations.map(({ id }) => id);
    const agent = agents.get(node)!;
    const { answer } = agent.report({
      extra: [{ kind: 'run', payload: { event: 'accepted', operations, run: push.run } }],
    });
    const last = 'last' in answer ? answer.last : undefined;
    return {
      body: { entry: { ...last, log: agent.log }, outcome: 'accepted', run: push.run },
      kind: 'answer',
      status: 202,
    };
  },
  open: (node) => !offline.has(node),
  version,
});

function serve(checkout: string | undefined) {
  const locks = join(folder, 'push');
  holdStalePending(database, locks, now());
  runner = procedureRunner({
    checkout,
    database,
    elapsed: () => {
      looks += 1;
      return waited;
    },
    limitMs,
    now,
    pollMs: 2,
    pushLocks: locks,
    pusher: runPusher({ calls, database, now, sleep: async () => {}, version }),
    version,
    warn: () => {},
  });
}
async function restart(checkout: string) {
  await runner.stop();
  serve(checkout);
  runner.resume();
}

const checkoutOf = (text = twoStages, files: Readonly<Record<string, string>> = {}) =>
  procedureCheckout({ ...hosts, [file]: text, ...files });

type Over = { from?: string; onFailure?: FailureChoice; procedure?: string };
async function ask(checkout: string, { from, onFailure, procedure = 'update' }: Over = {}) {
  const inputs = new Map(procedure === 'update' ? [['version', '2.4.0']] : []);
  const request = { from, inputs, onFailure, procedure };
  const { digest } = await composeProcedure({ checkout, database }, request);
  return runner.start({ ...request, digest });
}
async function start(checkout: string, over?: Over): Promise<ProcedureRunIdentity> {
  const answer = await ask(checkout, over);
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  return answer.run;
}

const store = () => procedureStore(database);
const reached = async (count: number) => poll(() => pushes.length).toBe(count);
const settled = async () => {
  const before = looks;
  await poll(() => looks).toBeGreaterThan(before + 6);
};
const stopped = async (run: ProcedureRunIdentity) => {
  await poll(() => store().get(run)!.state).toBe('stopped');
  return store().get(run)!;
};
const rollback = () => store().latestRollback('update')!;
const rolledBack = async () => {
  await poll(() => rollback().state).not.toBe('running');
  return rollback();
};
/** Waits long enough to show that a run which stopped starts no rollback. */
const noRollback = async (run: ProcedureRunIdentity) => {
  await stopped(run);
  expect(store().latestRollback('update')).toBeUndefined();
  expect(store().running()).toEqual([]);
};
const inPlace = (run: ProcedureRunIdentity) =>
  stepsInPlace(database, store().get(run)!.attempt).map(
    ({ node, stage, step, unknown }) =>
      `${stage} ${node} ${step}${unknown === undefined ? '' : ` ${unknown}`}`,
  );

type End =
  | 'completed'
  | 'failed'
  | 'check-failed'
  | 'settled'
  | 'interrupted'
  | 'never-ran'
  | 'working';
const entry = (payload: JsonValue) => ({ kind: 'operation' as const, payload });

/**
 * Reports for the Agent of `node` how its last run went: each operation completed unless `ends` says
 * otherwise of its step, and those after one that did not complete skipped.
 */
function finish(node: NodeIdentity, ends: Readonly<Record<string, End>> = {}) {
  const { push } = pushes.findLast((each) => each.node === node)!;
  const { run } = push;
  const agent = agents.get(node)!;
  const word = push.operations[0]!.formula === 'procedures.down' ? 'down' : 'apply';
  let over = false;
  for (const { id: operation } of push.operations) {
    const end = ends[operation.split('.').at(-1)!] ?? 'completed';
    const working = entry({ operation, run, status: 'working' });
    const failed = (more: Readonly<Record<string, JsonValue>>) =>
      entry({ detail: `${word} exited 1`, operation, run, status: 'failed', ...more });
    const cut = failed({ detail: 'the Agent stopped', interrupted: true });
    if (over) {
      agent.report({ extra: [entry({ detail: 'not tried', operation, run, status: 'skipped' })] });
      continue;
    }
    over = end !== 'completed' && end !== 'settled';
    if (end === 'never-ran') {
      agent.report({ extra: [working, cut] });
      continue;
    }
    agent.report({ extra: [working] });
    if (end === 'working') {
      return;
    }
    const last = {
      'check-failed': failed({ detail: 'check exited 9' }),
      completed: entry({
        applyStarted: true,
        detail: `${word} exited 0`,
        operation,
        run,
        status: 'completed',
      }),
      failed: failed({ applyStarted: true }),
      interrupted: cut,
      settled: entry({ detail: 'already holds', operation, run, status: 'completed' }),
    }[end];
    agent.report({ extra: [last] });
  }
  agent.report({ extra: [{ kind: 'run', payload: { event: 'ended', run } }] });
}

const goAway = (node: NodeIdentity) => {
  offline.add(node);
  agents.get(node)!.disconnect();
};
const comeBack = (node: NodeIdentity) => {
  offline.delete(node);
  agents.get(node)!.connect();
};

const sent = (from = 0) =>
  pushes.slice(from).map(({ node, push }) => ({
    node,
    operations: push.operations.map(({ id }) => id.replace(/^procedures\./u, '')),
  }));

/** Starts `update` and has its `clients` stage fail on node-b, so that both stages roll back. */
async function failInClients(checkout: string, over?: Over) {
  serve(checkout);
  const run = await start(checkout, over);
  await reached(1);
  finish(nodeA);
  await reached(3);
  finish(nodeA);
  finish(nodeB, { update: 'failed' });
  return run;
}

test('a failed step rolls back every stage in reverse order, its own down first, and ends the attempt', async () => {
  const checkout = checkoutOf();
  const run = await failInClients(checkout);
  expect(await stopped(run)).toMatchObject({
    reason: expect.stringMatching(
      /^Stage clients did not succeed: action update failed on node-b/u,
    ),
    stages: [{ state: 'completed' }, { state: 'stopped' }],
  });
  await reached(5);
  // Recorded with all of it before anything is sent, under the approval of the run.
  expect(rollback()).toMatchObject({
    attempt: run,
    digest: store().get(run)!.digest,
    stages: [
      { name: 'clients', state: 'running' },
      {
        name: 'server',
        nodes: [
          {
            downs: [
              { action: true, name: 'migrate' },
              { action: false, name: 'install' },
            ],
            left: [{ action: true, name: 'snapshot', why: 'no-down' }],
          },
        ],
        state: 'pending',
      },
    ],
  });
  const downs = ['down:update.clients.update', 'down:update.clients.stop'];
  expect(sent(3)).toEqual([
    { node: nodeA, operations: downs },
    { node: nodeB, operations: downs },
  ]);
  expect(pushes[4]!.push.operations.map(({ requires }) => requires)).toEqual([
    [],
    ['procedures.down:update.clients.update'],
  ]);
  finish(nodeB);
  await settled();
  // The stage above waits for every Node of this one.
  expect(pushes).toHaveLength(5);
  finish(nodeA);
  await reached(6);
  expect(sent(5)).toEqual([
    { node: nodeA, operations: ['down:update.server.migrate', 'down:update.server.install'] },
  ]);
  expect(pushes[5]!.push.operations[1]).toMatchObject({
    inputs: { down: 'rm installed', inputs: { VERSION: '2.4.0' } },
  });
  expect(store().sealedInputs(run)).toBeDefined();
  finish(nodeA);
  expect(await rolledBack()).toMatchObject({
    reason: undefined,
    stages: [{ state: 'completed' }, { state: 'completed' }],
    state: 'completed',
  });
  expect(inPlace(run)).toEqual(['server node-a snapshot']);
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  expect(store().sealedInputs(run)).toBeUndefined();
  expect(store().get(run)!.state).toBe('stopped');
});

test('a stage’s rollback is a run in the Node’s activity audit log that names it as one', async () => {
  const run = await failInClients(checkoutOf());
  await stopped(run);
  await reached(5);
  finish(nodeB);
  const { push } = pushes[4]!;
  const activity = readActivity(database, nodeB).filter((each) => each.run === push.run);
  expect(activity.map(({ event, subject }) => [event, subject])).toEqual([
    ['planned', 'procedures.down:update.clients.update'],
    ['planned', 'procedures.down:update.clients.stop'],
    ['working', 'procedures.down:update.clients.update'],
    ['completed', 'procedures.down:update.clients.update'],
    ['working', 'procedures.down:update.clients.stop'],
    ['completed', 'procedures.down:update.clients.stop'],
  ]);
  expect(JSON.stringify(activity[0])).toContain(
    'rollback of stage clients of procedure update: run the down of update (user)',
  );
});

/** Starts `text` with its stage `server` ended on node-a as `ends` says. */
async function endServer(
  ends: Readonly<Record<string, End>>,
  { over, text = twoStages }: { readonly over?: Over; readonly text?: string } = {},
) {
  const checkout = checkoutOf(text);
  const before = pushes.length;
  await runner?.stop();
  serve(checkout);
  const run = await start(checkout, over);
  await reached(before + 1);
  finish(nodeA, ends);
  return run;
}

test('a step whose check failed rolls back the steps above it, and not itself', async () => {
  const run = await endServer({
    install: 'completed',
    migrate: 'completed',
    snapshot: 'completed',
  });
  await reached(3);
  finish(nodeA, { stop: 'check-failed' });
  finish(nodeB);
  await stopped(run);
  await reached(4);
  expect(sent(3)).toEqual([
    { node: nodeB, operations: ['down:update.clients.update', 'down:update.clients.stop'] },
  ]);
  finish(nodeB);
  await reached(5);
});

test('the failure choice stop leaves the work in place', async () => {
  const run = await endServer({ migrate: 'failed' }, { over: { onFailure: 'stop' } });
  await noRollback(run);
  expect(inPlace(run)).toHaveLength(3);
});

test('a step whose outcome is unknown starts no rollback, also when a step failed on another Node', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  const run = await start(checkout, { from: 'clients' });
  await reached(2);
  finish(nodeA, { update: 'failed' });
  finish(nodeB, { update: 'interrupted' });
  await noRollback(run);
});

test('a Node that went away during the stage starts no rollback, also when it reports before the stop', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  const run = await start(checkout, { from: 'clients' });
  await reached(2);
  goAway(nodeB);
  await settled();
  waited += limitMs;
  await poll(() => store().givenUp(pushes.find(({ node }) => node === nodeB)!.push.run)).toBe(true);
  comeBack(nodeB);
  finish(nodeB);
  finish(nodeA, { update: 'failed' });
  await noRollback(run);
});

test('a Node that the stage never reached starts no rollback', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  refuses.add(nodeB);
  const run = await start(checkout, { from: 'clients' });
  await reached(1);
  finish(nodeA, { update: 'failed' });
  await noRollback(run);
  expect(store().get(run)!.reason).toContain('never reached node-b');
});

test('a step that an Agent’s restart kept from starting is no failed step, and its outcome is known', async () => {
  const alone = await endServer({ migrate: 'never-ran' });
  await noRollback(alone);
  const run = await start(checkoutOf(), { from: 'clients' });
  await reached(3);
  finish(nodeA, { update: 'failed' });
  finish(nodeB, { update: 'never-ran' });
  await stopped(run);
  expect(rollback().state).toBe('running');
});

test('a stage that could not be sent starts no rollback', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  failedNetworkChange(database, nodeB, now());
  finish(nodeA);
  await noRollback(run);
  expect(store().get(run)!.reason).toMatch(/clients did not start.*recovery hold/u);
});

test('a failed step starts no rollback when nothing in place declares a down', async () => {
  await noRollback(await endServer({ snapshot: 'failed' }));
  await noRollback(await endServer({ install: 'settled', migrate: 'check-failed' }));
});

const network = (node: NodeIdentity, phases: readonly ('changing' | 'checking')[]) => {
  const { push } = pushes.findLast((each) => each.node === node)!;
  const { id: operation } = push.operations[0]!;
  const { run } = push;
  agents.get(node)!.report({ extra: [entry({ operation, run, status: 'working' })] });
  for (const phase of phases) {
    agents.get(node)!.report({
      extra: [{ kind: 'run', payload: { event: 'network', operation, phase, run } }],
    });
  }
  const failed = { applyStarted: true, detail: 'it failed', operation, run, status: 'failed' };
  agents.get(node)!.report({
    extra: [entry(failed), { kind: 'run', payload: { event: 'ended', run } }],
  });
};
const route = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps: [{name: install, apply: install, down: remove}]
  - name: route
    on: {node: node-b}
    steps: [{name: route, changesNetwork: true, apply: route, down: unroute}]
`;

test('a failed network check starts no rollback', async () => {
  const run = await endServer({}, { text: route });
  await reached(2);
  network(nodeB, ['changing', 'checking']);
  await noRollback(run);
});

test('a failed step that left a network recovery hold starts one, which stops where it cannot send', async () => {
  const run = await endServer({}, { text: route });
  await reached(2);
  network(nodeB, ['changing']);
  await stopped(run);
  expect(await rolledBack()).toMatchObject({
    reason: expect.stringMatching(
      /^Stage route was not rolled back, and none of its downs was sent\. node-b has a network recovery hold/u,
    ),
    stages: [{ state: 'stopped' }, { state: 'pending' }],
    state: 'stopped',
  });
  expect(pushes).toHaveLength(2);
});

const rollout = `  - name: config
    on: {node: node-b}
    rollout: [{use: tool}]
`;
const withTool = { 'layers/base/recipes.yaml': toolRecipe('v1') };

/** Reports for node-b that the rollout stage's file is in place. */
function deliver() {
  finish(nodeB);
  agents.get(nodeB)!.report({ formulas: allFormulas, observed: observedFiles({ '~/tool': 'v1' }) });
}

test('a rollout stage between two stages with steps is passed over, and named as delivered', async () => {
  const checkout = checkoutOf(server + rollout + clients, withTool);
  agents.get(nodeB)!.report({ formulas: allFormulas, observed: observedFiles({}) });
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA);
  await reached(2);
  deliver();
  await reached(4);
  finish(nodeA);
  finish(nodeB, { stop: 'failed' });
  await stopped(run);
  await reached(6);
  finish(nodeA);
  finish(nodeB);
  await reached(7);
  expect(sent(6)[0]?.operations).toEqual([
    'down:update.server.migrate',
    'down:update.server.install',
  ]);
  finish(nodeA);
  const { stages, state } = await rolledBack();
  expect(state).toBe('completed');
  expect(stages.map(({ name }) => name)).toEqual(['clients', 'config', 'server']);
  expect(stages[1]).toMatchObject({
    nodes: [{ downs: [], left: [{ why: 'released' }], node: nodeB }],
    rollout: true,
  });
  expect(describeRollback(rollbackStatus(database, rollback()))).toEqual(
    expect.arrayContaining([
      'Stage config: delivered, not rolled back. To take it back, restore the earlier text in the folder and run the procedure again.',
      '  node-b: delivered, not rolled back',
    ]),
  );
});

test('a rollout stage that did not succeed starts no rollback', async () => {
  const checkout = checkoutOf(server + rollout + clients, withTool);
  agents.get(nodeB)!.report({ formulas: allFormulas, observed: observedFiles({}) });
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA);
  await reached(2);
  const { push } = pushes[1]!;
  finish(nodeB, { [push.operations[0]!.id.split('.').at(-1)!]: 'failed' });
  await noRollback(run);
  expect(store().get(run)!.reason).toMatch(/^Stage config did not succeed/u);
});

test('a rerun that fails in an early stage rolls back from the last stage with work in place', async () => {
  const checkout = checkoutOf();
  const first = await failInClients(checkout, { onFailure: 'stop' });
  await noRollback(first);
  const second = await start(checkout);
  await reached(4);
  finish(nodeA, { install: 'settled', migrate: 'failed' });
  await stopped(second);
  await reached(6);
  expect(sent(4).map(({ node }) => node)).toEqual([nodeA, nodeB]);
  finish(nodeA);
  finish(nodeB);
  await reached(7);
  // The first run applied `install`, which the check of the second settled.
  expect(sent(6)[0]?.operations).toEqual([
    'down:update.server.migrate',
    'down:update.server.install',
  ]);
  finish(nodeA);
  expect((await rolledBack()).state).toBe('completed');
  expect(rollback().attempt).toBe(first);
});

test('a rerun with --from that fails rolls back the stages it skipped too', async () => {
  const checkout = checkoutOf();
  const first = await failInClients(checkout, { onFailure: 'stop' });
  await noRollback(first);
  const second = await start(checkout, { from: 'clients' });
  await reached(5);
  finish(nodeB);
  finish(nodeA, { stop: 'failed' });
  await stopped(second);
  await reached(7);
  // The first run’s work on node-a is in place although the second failed before it.
  expect(sent(5)[0]?.operations).toEqual([
    'down:update.clients.update',
    'down:update.clients.stop',
  ]);
  finish(nodeA);
  finish(nodeB);
  await reached(8);
  expect(sent(7)[0]?.operations).toEqual([
    'down:update.server.migrate',
    'down:update.server.install',
  ]);
  finish(nodeA);
  expect((await rolledBack()).state).toBe('completed');
  expect(rollback().stages[1]?.nodes[0]?.left).toEqual([
    { action: true, name: 'snapshot', why: 'no-down' },
  ]);
});

test('a Node that a stage no longer selects is rolled back too', async () => {
  const checkout = checkoutOf();
  const first = await failInClients(checkout, { onFailure: 'stop' });
  await noRollback(first);
  writeFileSync(join(checkout, file), twoStages.replace('{tag: client}', '{node: node-a}'));
  const second = await start(checkout, { from: 'clients' });
  await reached(4);
  finish(nodeA, { stop: 'failed' });
  await stopped(second);
  await reached(6);
  expect(sent(4).map(({ node }) => node)).toEqual([nodeA, nodeB]);
});

/** Has both stages roll back, up to the downs of `clients` sent to both Nodes. */
async function rollingBack(checkout = checkoutOf()) {
  const run = await failInClients(checkout);
  await stopped(run);
  await reached(5);
  return { checkout, run };
}
const lines = () => describeRollback(rollbackStatus(database, rollback()));

test('a down that fails skips the rest of its Node’s downs, lets the other Nodes finish and stops the rollback', async () => {
  const { run } = await rollingBack();
  finish(nodeB, { update: 'failed' });
  await settled();
  expect(rollback().state).toBe('running');
  finish(nodeA);
  expect(await rolledBack()).toMatchObject({
    reason:
      'Stage clients was not rolled back: the down of update failed on node-b: down exited 1.',
    stages: [{ state: 'stopped' }, { state: 'pending' }],
    state: 'stopped',
  });
  expect(pushes).toHaveLength(5);
  expect(inPlace(run)).toEqual([
    'server node-a snapshot',
    'server node-a install',
    'server node-a migrate',
    'clients node-b stop',
    'clients node-b update',
  ]);
  expect(attemptToContinue(database, 'update')).toBe(run);
  expect(store().sealedInputs(run)).toBeDefined();
  expect(lines().slice(1)).toEqual([
    'Stage clients: stopped',
    '  node-a: rolled back',
    '    update (action): rolled back, down exited 0',
    '    stop (action): rolled back, down exited 0',
    '  node-b: did not complete',
    '    update (action): down failed, down exited 1',
    '    stop (action): skipped, not tried',
    'Stage server: not started',
    '  node-a: not started',
    '    migrate (action): pending',
    '    install: pending',
    '    snapshot (action): left in place, it declares no down',
    'The rollback stopped: Stage clients was not rolled back: the down of update failed on node-b: down exited 1.',
  ]);
});

test('a down whose outcome is unknown stops the rollback, and no Hub sends it again', async () => {
  const { checkout, run } = await rollingBack();
  finish(nodeA);
  finish(nodeB, { update: 'interrupted' });
  expect((await rolledBack()).reason).toBe(
    'Stage clients was not rolled back: the Agent of node-b restarted during the down of update. Its outcome is unknown, and nothing runs it again without a new approval. Check node-b before you roll back again.',
  );
  await restart(checkout);
  expect(store().running()).toEqual([]);
  expect(pushes).toHaveLength(5);
  expect(inPlace(run)).toContain('clients node-b update down');
  expect(lines()).toContain('    update (action): interrupted, the Agent stopped');
});

test('a Node that goes away during its downs stops the rollback after 10 minutes, and its late report ends the attempt', async () => {
  const one = `inputs: [version]\nstages:\n${clients}`;
  const checkout = checkoutOf(one);
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  finish(nodeA);
  finish(nodeB, { update: 'failed' });
  await stopped(run);
  await reached(4);
  finish(nodeA);
  finish(nodeB, { update: 'working' });
  goAway(nodeB);
  await settled();
  waited += limitMs;
  expect((await rolledBack()).reason).toMatch(
    /^Stage clients was not rolled back: node-b went away and did not return within 10 minutes/u,
  );
  expect(attemptToContinue(database, 'update')).toBe(run);
  expect(store().sealedInputs(run)).toBeDefined();
  expect(rollbackStatus(database, rollback())).toMatchObject({
    stages: [{ nodes: [{ outcome: 'completed' }, { outcome: 'unknown' }], state: 'stopped' }],
    state: 'stopped',
  });
  comeBack(nodeB);
  finish(nodeB);
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  expect(store().sealedInputs(run)).toBeUndefined();
  expect(rollbackStatus(database, rollback())).toMatchObject({
    stages: [{ state: 'completed' }],
    state: 'completed',
  });
  expect(lines()[0]).toMatch(/^Rolled back, started .*, ended .*\.$/u);
  expect(lines().join('\n')).not.toContain('stopped');
  expect(pushes).toHaveLength(4);
});

test('a Node that is not Ready within 10 minutes stops the rollback before anything of the stage is sent', async () => {
  await rollingBack();
  finish(nodeB);
  finish(nodeA);
  goAway(nodeA);
  await poll(() => rollback().stages[1]?.state).toBe('waiting');
  await settled();
  waited += limitMs - 1;
  await settled();
  expect(rollback().state).toBe('running');
  waited += 1;
  expect((await rolledBack()).reason).toBe(
    'Stage server was not rolled back, and none of its downs was sent. The Hub waited 10 minutes, and node-a was not Ready.',
  );
  expect(pushes).toHaveLength(5);
});

test('a stage’s rollback waits for a Node that has another run in progress', async () => {
  await rollingBack();
  const other = newRunIdentity();
  finish(nodeB);
  finish(nodeA);
  runStore(database).recordPending(nodeA, other, agents.get(nodeA)!.log, [], now());
  await poll(() => rollback().stages[1]?.state).toBe('waiting');
  await settled();
  expect(pushes).toHaveLength(5);
  runStore(database).recordRefused(other, 'x', 'x', now());
  await reached(6);
});

test('a Node with a network recovery hold stops the rollback without a wait', async () => {
  await rollingBack();
  finish(nodeB);
  finish(nodeA);
  failedNetworkChange(database, nodeA, now());
  expect((await rolledBack()).reason).toMatch(
    /^Stage server was not rolled back.*node-a has a network recovery hold/u,
  );
  expect(pushes).toHaveLength(5);
});

test.each([
  [
    'an edit to a down',
    file,
    twoStages.replace('rm installed', 'rm other'),
    /step install of stage server changed on node-a/u,
  ],
  [
    'an edit to a variable that a down takes',
    'layers/base/variables.yaml',
    'port: 9090\n',
    /step update of stage clients changed on node-a/u,
  ],
  ['a file that no longer reads', file, 'stages: 1', /can no longer be planned: .*is invalid/u],
])('%s stops the rollback before its next stage', async (_what, path, text, message) => {
  const { checkout } = await rollingBack();
  writeFileSync(join(checkout, path), text);
  finish(nodeB);
  finish(nodeA);
  expect(await rolledBack()).toMatchObject({
    reason: expect.stringMatching(message),
    stages: [{ state: 'completed' }, { state: 'stopped' }],
  });
  expect(pushes).toHaveLength(5);
});

test('an edit made while the step failed stops the rollback before its first stage, with its downs on record', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  writeFileSync(join(checkout, file), twoStages.replace('down: unmigrate', 'down: other'));
  finish(nodeA, { migrate: 'failed' });
  await stopped(run);
  expect(await rolledBack()).toMatchObject({
    reason: expect.stringMatching(/step migrate of stage server changed on node-a/u),
    stages: [{ name: 'server', nodes: [{ downs: [{ name: 'migrate' }, { name: 'install' }] }] }],
  });
  expect(pushes).toHaveLength(1);
});

test('an edit to a down in a stage that --from skipped stops the rollback', async () => {
  const checkout = checkoutOf();
  await noRollback(await failInClients(checkout, { onFailure: 'stop' }));
  const second = await start(checkout, { from: 'clients' });
  await reached(5);
  finish(nodeB);
  finish(nodeA, { stop: 'failed' });
  await stopped(second);
  await reached(7);
  writeFileSync(join(checkout, file), twoStages.replace('rm installed', 'rm other'));
  finish(nodeA);
  finish(nodeB);
  expect((await rolledBack()).reason).toMatch(
    /the down of step install of stage server, which an earlier run left in place on node-a, changed/u,
  );
});

test('a store that lost the input values stops the rollback', async () => {
  await rollingBack();
  database.run('DELETE FROM store_entry WHERE name GLOB ?', ['procedure-inputs/*']);
  finish(nodeA);
  finish(nodeB);
  expect((await rolledBack()).reason).toMatch(/no longer holds the input values/u);
  expect(pushes).toHaveLength(5);
});

test('a Hub that restarts during a rollback settles the downs it sent, sends nothing twice and goes on', async () => {
  const { checkout } = await rollingBack();
  finish(nodeA);
  await restart(checkout);
  await settled();
  expect(pushes).toHaveLength(5);
  finish(nodeB);
  await reached(6);
  await runner.stop();
  finish(nodeA);
  serve(checkout);
  runner.resume();
  expect((await rolledBack()).state).toBe('completed');
  expect(pushes).toHaveLength(6);
});

test('a down that a refused push never carried is sent again', async () => {
  const run = await endServer({});
  await reached(3);
  finish(nodeA);
  refuses.add(nodeB);
  finish(nodeB, { update: 'failed' });
  await stopped(run);
  await reached(4);
  await settled();
  refuses.clear();
  waited += 60_000;
  await reached(5);
  finish(nodeA);
  finish(nodeB);
  await reached(6);
});

test('a Node that a rollback has work on is in a procedure run for another start', async () => {
  const checkout = checkoutOf(twoStages, {
    'fleet/procedures/other.yaml':
      'stages: [{name: only, on: {node: node-a}, steps: [{name: go, apply: go}]}]',
  });
  await rollingBack(checkout);
  expect(await ask(checkout, { procedure: 'other' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringContaining('node-a is in a run of update that is still going')],
  });
  expect((await ask(checkout)).outcome).toBe('refused');
});

test('a run after a stopped rollback continues the attempt, and its failure rolls back what is in place then', async () => {
  const { checkout, run } = await rollingBack();
  finish(nodeA);
  finish(nodeB, { update: 'failed' });
  await rolledBack();
  const next = await start(checkout);
  expect(store().get(next)!.attempt).toBe(run);
  expect(store().latestRollback('update')).toBeUndefined();
  await reached(6);
  finish(nodeA, { snapshot: 'failed' });
  await stopped(next);
  await reached(7);
  // What the stopped rollback took back is not taken back again.
  expect(sent(6)).toEqual([
    { node: nodeB, operations: ['down:update.clients.update', 'down:update.clients.stop'] },
  ]);
});

// Each down that takes the output carries the step that writes it, so its apply is sent four times.
const takes = (name: string) =>
  `      - {name: ${name}, inputs: {PLACE: {step: big, output: place}}, apply: x, down: x}\n`;

test('downs too large for one run stop the rollback before any is sent, and the reason says so', async () => {
  const run = await endServer(
    { four: 'failed' },
    {
      text: `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: big, outputs: [place], check: x, apply: "${'x'.repeat(1_200_000)}", down: x}
${takes('two')}${takes('three')}${takes('four')}`,
    },
  );
  await stopped(run);
  expect((await rolledBack()).reason).toMatch(
    /the rollback of stage server is \d+ bytes for node-a, and one run carries at most \d+\.$/u,
  );
  expect(pushes).toHaveLength(1);
});

test('a rollback under an approval of its own is driven the same way, and stops for a change of its downs only', async () => {
  const checkout = checkoutOf();
  const run = await failInClients(checkout, { onFailure: 'stop' });
  await noRollback(run);
  const record = store().get(run)!;
  store().recordRollback(
    {
      attempt: run,
      digest: 'e'.repeat(64),
      identity: newProcedureRunIdentity(),
      stages: rollbackStages({
        approved: approvedSteps(record),
        inPlace: stepsInPlace(database, run),
        order: record.order,
        released: [],
      }),
    },
    now(),
  );
  // Another step's apply is no part of what this approval binds.
  const edited = twoStages.replace('apply: snapshot', 'apply: other');
  writeFileSync(join(checkout, file), edited);
  await restart(checkout);
  await reached(5);
  writeFileSync(join(checkout, file), edited.replace('rm installed', 'rm other'));
  finish(nodeA);
  finish(nodeB);
  expect((await rolledBack()).reason).toMatch(
    /changed since the approval: the down of step install of stage server changed on node-a\.$/u,
  );
  expect(pushes).toHaveLength(5);
  expect(store().rollbackUnder(run)).toBeUndefined();
});

// A rollback by command: docs/procedures.md, "Roll back by command".

const planBack = async (checkout: string) =>
  planRollback({ checkout, database, version }, 'update');
async function rollBack(checkout: string): Promise<ProcedureRunIdentity> {
  const { digest } = await planBack(checkout);
  const answer = await runner.startRollback({ digest, procedure: 'update' });
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  return answer.run;
}

test('a completed attempt rolls back by command, and is over with its input values gone', async () => {
  const checkout = checkoutOf();
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA);
  await reached(3);
  finish(nodeA);
  finish(nodeB);
  await poll(() => store().get(run)!.state).toBe('completed');
  const planned = await planBack(checkout);
  expect(planned).toMatchObject({
    latestRun: { endedAt: store().get(run)!.endedAt, state: 'completed' },
    warnings: [expect.stringMatching(/latest run completed.*cannot show what has changed/u)],
  });
  expect(describeRollbackPlan(planned)[0]).toMatch(
    /^update: rollback of the attempt that completed \S+Z\.$/u,
  );
  const identity = await rollBack(checkout);
  await reached(5);
  expect(rollback()).toMatchObject({ attempt: run, digest: planned.digest, identity });
  finish(nodeA);
  finish(nodeB);
  await reached(6);
  finish(nodeA);
  expect((await rolledBack()).state).toBe('completed');
  const inClients = ['down:update.clients.update', 'down:update.clients.stop'];
  expect(sent(3)).toEqual([
    { node: nodeA, operations: inClients },
    { node: nodeB, operations: inClients },
    { node: nodeA, operations: ['down:update.server.migrate', 'down:update.server.install'] },
  ]);
  expect(attemptToContinue(database, 'update')).toBeUndefined();
  expect(store().sealedInputs(run)).toBeUndefined();
  await expect(planBack(checkout)).rejects.toThrow(/was rolled back already/u);
});

test('a rollback by command takes back the whole attempt after a rerun with --from', async () => {
  const checkout = checkoutOf();
  await noRollback(await failInClients(checkout, { onFailure: 'stop' }));
  const again = await start(checkout, { from: 'clients', onFailure: 'stop' });
  await reached(5);
  finish(nodeA, { stop: 'interrupted' });
  finish(nodeB);
  await noRollback(again);
  expect((await planBack(checkout)).stages).toMatchObject([
    {
      name: 'clients',
      nodes: [
        { downs: [{ name: 'update' }, { name: 'stop', unknown: 'apply' }], node: nodeA },
        { downs: [{ name: 'update' }, { name: 'stop' }], node: nodeB },
      ],
    },
    { name: 'server', nodes: [{ downs: [{ name: 'migrate' }, { name: 'install' }] }] },
  ]);
  await rollBack(checkout);
  await reached(7);
  finish(nodeA);
  finish(nodeB);
  await reached(8);
  finish(nodeA);
  expect((await rolledBack()).state).toBe('completed');
});

test('a second rollback repeats no completed down, and repeats one whose outcome was unknown', async () => {
  const { checkout, run } = await rollingBack();
  finish(nodeA, { stop: 'failed' });
  finish(nodeB, { stop: 'interrupted' });
  await rolledBack();
  const planned = await planBack(checkout);
  expect(planned.stages[0]).toMatchObject({
    name: 'clients',
    nodes: [
      { downs: [{ name: 'stop' }], node: nodeA },
      { downs: [{ name: 'stop', unknown: 'down' }], node: nodeB },
    ],
  });
  expect(describeRollbackPlan(planned)).toContain(
    '    run the down of stop (user) [outcome unknown: its down may have run already]',
  );
  await rollBack(checkout);
  await reached(7);
  const operations = ['down:update.clients.stop'];
  expect(sent(5)).toEqual([
    { node: nodeA, operations },
    { node: nodeB, operations },
  ]);
  finish(nodeA);
  finish(nodeB);
  await reached(8);
  finish(nodeA);
  expect((await rolledBack()).state).toBe('completed');
  expect(store().sealedInputs(run)).toBeUndefined();
});

test('the plan names a rollout stage that released, with what takes it back', async () => {
  const checkout = checkoutOf(server + rollout, withTool);
  agents.get(nodeB)!.report({ formulas: allFormulas, observed: observedFiles({}) });
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA);
  await reached(2);
  deliver();
  await poll(() => store().get(run)!.state).toBe('completed');
  const planned = await planBack(checkout);
  expect(planned.left).toEqual([
    { nodes: [nodeB], stage: 'config', why: 'released' },
    { action: true, node: nodeA, stage: 'server', step: 'snapshot', why: 'no-down' },
  ]);
  expect(describeRollbackPlan(planned)).toContain(
    '  Stage config, node-b: what the stage released stays delivered. To take it back, restore the earlier text in the folder and run the procedure again.',
  );
});

/** Stops a run whose steps on node-a are in place, with nothing left going. */
async function stopInServer(text = twoStages) {
  const run = await endServer({ migrate: 'failed' }, { over: { onFailure: 'stop' }, text });
  await noRollback(run);
  return run;
}
const refusedFor = async (checkout: string, problem: RegExp) => {
  const { digest } = await planBack(checkout);
  expect(await runner.startRollback({ digest, procedure: 'update' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringMatching(problem)],
  });
  expect(store().latestRollback('update')).toBeUndefined();
};

test('a Node with work in place that fails a check keeps the rollback from starting', async () => {
  await stopInServer();
  const checkout = checkoutOf(twoStages, {
    'fleet/procedures/other.yaml':
      'stages: [{name: only, on: {node: node-a}, steps: [{name: go, apply: go}]}]',
  });
  await restart(checkout);
  // The rollback has nothing for node-b, so it need not be Ready.
  goAway(nodeB);
  goAway(nodeA);
  await refusedFor(checkout, /^node-a is not Ready/u);
  comeBack(nodeA);
  agents.get(nodeA)!.report({ formulas: [] });
  await refusedFor(checkout, /^node-a's Agent cannot run/u);
  agents.get(nodeA)!.report({ formulas: allFormulas });
  const other = await start(checkout, { procedure: 'other' });
  await reached(2);
  await refusedFor(checkout, /^node-a is in a run of other that is still going/u);
  finish(nodeA, { go: 'working' });
  goAway(nodeA);
  await settled();
  waited += limitMs;
  await stopped(other);
  comeBack(nodeA);
  await refusedFor(checkout, /^node-a has not reported how run/u);
  finish(nodeA);
  failedNetworkChange(database, nodeA, now());
  const { digest } = await planBack(checkout);
  expect(await runner.startRollback({ digest, procedure: 'update' })).toMatchObject({
    outcome: 'refused',
    problems: expect.arrayContaining([
      expect.stringMatching(/^node-a has a network recovery hold/u),
    ]),
  });
  expect(pushes).toHaveLength(2);
});

test('a digest that is not the plan the Hub makes now starts no rollback', async () => {
  await stopInServer();
  const checkout = checkoutOf();
  await restart(checkout);
  const { digest } = await planBack(checkout);
  writeFileSync(join(checkout, file), twoStages.replace('rm installed', 'rm other'));
  const request = { digest, procedure: 'update' };
  expect(await runner.startRollback(request)).toEqual({ outcome: 'plan-changed' });
  writeFileSync(join(checkout, file), 'stages: 1');
  expect(await runner.startRollback(request)).toMatchObject({ outcome: 'invalid' });
  expect(store().latestRollback('update')).toBeUndefined();
  await runner.stop();
  expect(await runner.startRollback(request)).toEqual({ outcome: 'stopping' });
  serve(undefined);
  expect(await runner.startRollback(request)).toEqual({ outcome: 'no-fleet' });
});

test('a down that a late report settles while the Hub reads the folder is not sent again', async () => {
  const { checkout } = await rollingBack();
  finish(nodeA);
  finish(nodeB, { update: 'working' });
  goAway(nodeB);
  await settled();
  waited += limitMs;
  await rolledBack();
  comeBack(nodeB);
  const { digest } = await planBack(checkout);
  const { open } = fs;
  let reported = false;
  const opened = vi.spyOn(fs, 'open').mockImplementation(async (path, ...rest) => {
    if (!reported && String(path).endsWith('variables.yaml')) {
      reported = true;
      finish(nodeB);
    }
    return open(path, ...rest);
  });
  onTestFinished(() => opened.mockRestore());
  expect(await runner.startRollback({ digest, procedure: 'update' })).toEqual({
    outcome: 'plan-changed',
  });
  expect(reported).toBe(true);
  expect(pushes).toHaveLength(5);
});

const apart = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps: [{name: install, apply: install, down: remove}]
  - name: other
    on: {node: node-b}
    steps: [{name: go, apply: go}]
`;
const going = (kind: string) => ({
  outcome: 'refused',
  problems: [expect.stringMatching(new RegExp(`^A ${kind} of update is still going`, 'u'))],
});
const other: Over = { from: 'other', onFailure: 'stop' };

test('a run does not start beside a rollback of the same procedure on other Nodes, and its plan warns', async () => {
  await endServer({ install: 'failed' }, { text: apart });
  await reached(2);
  const checkout = checkoutOf(apart);
  expect(await ask(checkout, other)).toEqual(going('rollback'));
  const request = { ...other, from: 'other', inputs: new Map([['version', '2.4.0']]) };
  const { warnings } = await planProcedure(
    { checkout, database, version },
    { ...request, procedure: 'update' },
  );
  expect(warnings).toEqual([expect.stringMatching(/^A rollback of update is still going/u)]);
  await expect(planBack(checkout)).rejects.toThrow(/A rollback of update is still going/u);
  expect(await runner.startRollback({ digest: 'd'.repeat(64), procedure: 'update' })).toEqual(
    going('rollback'),
  );
});

test('neither a rollback nor a run starts beside a run of the same procedure on other Nodes', async () => {
  const run = await endServer({ install: 'failed' }, { over: { onFailure: 'stop' }, text: apart });
  await noRollback(run);
  const checkout = checkoutOf(apart);
  await restart(checkout);
  const { digest } = await planBack(checkout);
  await start(checkout, other);
  await reached(2);
  expect(await runner.startRollback({ digest, procedure: 'update' })).toEqual(going('run'));
  await expect(planBack(checkout)).rejects.toThrow(/A run of update is still going/u);
  writeFileSync(join(checkout, file), apart.replace('node: node-b', 'node: node-a'));
  expect(await ask(checkout, other)).toEqual(going('run'));
  expect(store().running()).toHaveLength(1);
});

test('of a run and a rollback of one procedure asked for at the same time, one starts', async () => {
  const run = await endServer({ install: 'failed' }, { over: { onFailure: 'stop' }, text: apart });
  await noRollback(run);
  const checkout = checkoutOf(apart);
  await restart(checkout);
  const { digest } = await planBack(checkout);
  const request = {
    from: 'other',
    inputs: new Map([['version', '2.4.0']]),
    onFailure: 'stop' as const,
    procedure: 'update',
  };
  const approved = await composeProcedure({ checkout, database }, request);
  // They share no Node, so nothing but the procedure keeps them apart.
  const answers = await Promise.all([
    runner.startRollback({ digest, procedure: 'update' }),
    runner.start({ ...request, digest: approved.digest }),
  ]);
  expect(answers.map(({ outcome }) => outcome).toSorted()).toEqual(['refused', 'started']);
  expect(store().running()).toHaveLength(1);
});

const checkedClients = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps: [{name: install, apply: install, down: remove}]
  - name: clients
    on: {node: node-b}
    steps: [{name: update, check: x, apply: update}]
`;

/** Starts `checkedClients`, whose first stage completes and whose second fails, and leaves it stopped. */
async function stopInClients(checkout: string) {
  serve(checkout);
  const run = await start(checkout, { onFailure: 'stop' });
  await reached(1);
  finish(nodeA);
  await reached(2);
  finish(nodeB, { update: 'check-failed' });
  await noRollback(run);
  return run;
}

test('a Node that a run still going would roll back is in that run for another start', async () => {
  const checkout = checkoutOf(checkedClients, {
    'fleet/procedures/other.yaml':
      'stages: [{name: only, on: {node: node-a}, steps: [{name: go, apply: go}]}]',
  });
  await stopInClients(checkout);
  // It covers node-b, and rolls node-a back when it fails.
  await start(checkout, { from: 'clients', onFailure: 'rollback' });
  await reached(3);
  expect(await ask(checkout, { procedure: 'other' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringContaining('node-a is in a run of update that is still going')],
  });
});

const changed = { outcome: 'plan-changed' };

test('a down whose outcome is unknown needs a new approval, each time a rollback is interrupted', async () => {
  const checkout = checkoutOf(`inputs: [version]
stages: [{name: server, on: {node: node-a}, steps: [{name: window, apply: open, down: close}]}]
`);
  serve(checkout);
  const run = await start(checkout, { onFailure: 'stop' });
  await reached(1);
  finish(nodeA, { window: 'failed' });
  await noRollback(run);
  const interrupt = async (count: number) => {
    const { digest } = await planBack(checkout);
    const request = { digest, procedure: 'update' };
    expect((await runner.startRollback(request)).outcome).toBe('started');
    await reached(count);
    finish(nodeA, { window: 'interrupted' });
    expect((await rolledBack()).reason).toContain('nothing runs it again without a new approval');
    expect(await runner.startRollback(request)).toEqual(changed);
  };
  await interrupt(2);
  await interrupt(3);
});

test('the approval of a run does not start it again after its rollback was interrupted', async () => {
  const checkout = checkoutOf(checkedClients);
  await stopInClients(checkout);
  const over = { from: 'clients', onFailure: 'rollback' as const };
  const second = await start(checkout, over);
  const { digest } = store().get(second)!;
  await reached(3);
  finish(nodeB, { update: 'check-failed' });
  await reached(4);
  finish(nodeA, { install: 'interrupted' });
  await rolledBack();
  const inputs = new Map([['version', '2.4.0']]);
  expect(await runner.start({ ...over, digest, inputs, procedure: 'update' })).toEqual(changed);
  // A new plan shows the unknown outcome, and the run it approves reads that plan again as it goes.
  const third = await start(checkout, over);
  expect(store().get(third)!.earlier).toMatchObject([{ step: 'install', unknown: 'down' }]);
  await reached(5);
});

test('a rollback planned for a stopped attempt starts neither once it completed nor for the next attempt', async () => {
  const checkout = checkoutOf(checkedClients);
  await stopInClients(checkout);
  const { digest } = await planBack(checkout);
  const request = { digest, procedure: 'update' };
  const second = await start(checkout, { from: 'clients', onFailure: 'stop' });
  await reached(3);
  finish(nodeB);
  await poll(() => store().get(second)!.state).toBe('completed');
  expect(await runner.startRollback(request)).toEqual(changed);
  const next = await start(checkout, { onFailure: 'stop' });
  await reached(4);
  finish(nodeA);
  await reached(5);
  finish(nodeB, { update: 'check-failed' });
  await noRollback(next);
  expect(store().get(next)!.attempt).toBe(next);
  expect(await runner.startRollback(request)).toEqual(changed);
});

// An edit after the stop leaves a step that the rollback does not run without a value.

test('a variable that a Node lost for a step with nothing to roll back keeps neither plan from being made', async () => {
  const checkout = checkoutOf(
    `inputs: [version]
stages:
  - name: clients
    on: {tag: client}
    steps:
      - {name: stop, apply: stop, down: start}
      - {name: update, inputs: {PORT: "\${port}"}, apply: update}
`,
    {
      'layers/base/variables.yaml': 'name: x\n',
      'layers/tag-client/variables.yaml': 'port: 8080\n',
    },
  );
  serve(checkout);
  const run = await start(checkout, { onFailure: 'stop' });
  await reached(2);
  finish(nodeA);
  finish(nodeB, { stop: 'failed' });
  await noRollback(run);
  writeFileSync(join(checkout, 'fleet/hosts/node-b.yaml'), 'name: node-b\nos: debian\n');
  const onBoth = [
    { downs: [{ name: 'stop' }], node: nodeA },
    { downs: [{ name: 'stop' }], node: nodeB },
  ];
  expect((await planBack(checkout)).stages).toMatchObject([{ name: 'clients', nodes: onBoth }]);
  const planned = await planProcedure(
    { checkout, database, version },
    {
      from: undefined,
      inputs: new Map([['version', '2.4.0']]),
      onFailure: 'stop',
      procedure: 'update',
    },
  );
  expect(planned.stages[0]?.nodes.map(({ node }) => node)).toEqual([nodeA]);
  expect(planned.inPlace?.stages).toMatchObject([{ name: 'clients', nodes: onBoth }]);
});

test('an input added for a step with no down does not keep the rollback from being planned', async () => {
  await stopInServer(server);
  const edited = server
    .replace('[version]', '[version, schema]')
    .replace('{name: snapshot,', `{name: snapshot, inputs: {SCHEMA: "\${schema}"},`);
  expect((await planBack(checkoutOf(edited))).stages).toMatchObject([
    { name: 'server', nodes: [{ downs: [{ name: 'migrate' }, { name: 'install' }] }] },
  ]);
});
