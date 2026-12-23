import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { runPushSchema } from '@handspike/api/run.js';
import type { RunPush } from '@handspike/api/run.js';
import { jobDigest } from '@handspike/engine/jobs/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { applyPlan } from '../apply/apply.js';
import { applyFinisher } from '../apply/finisher.js';
import { at, nodeReporter } from '../apply/fixture.js';
import type { NodeReport } from '../apply/fixture.js';
import { planNode } from '../apply/plan.js';
import { holdStalePending, takePushLock } from '../apply/push-lock.js';
import { readActivity } from '../database/activity.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase, openExistingDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { procedureStore, runsToEnd } from '../database/procedures.js';
import type { ProcedureRunIdentity } from '../database/procedures.js';
import { releaseStore } from '../database/releases.js';
import { runStore } from '../database/runs.js';
import type { RecordedOperation } from '../database/runs.js';
import { composeNode } from '../fleet-node.js';
import { failedNetworkChange } from '../network/fixture.js';
import {
  allFormulas,
  captured,
  clientCheckout,
  clientsProcedure,
  guideBlock,
  guideCheckout,
  guideClient,
  observedFiles,
  observedPackages,
  observedSteps,
  toolRecipe,
} from '../rollouts/fixture.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { describePartFailure } from './describe.js';
import { connect } from './fixture.js';
import { composeProcedure, planProcedure } from './plan.js';
import { procedureRunner } from './runner.js';
import type { ProcedureRunner } from './runner.js';
import { describeStatus, procedureStatus } from './status.js';

// The run of a rollout stage in the serving Hub: docs/procedures.md, "How a rollout stage runs", over
// a real database with scripted Agents. A test ends an Agent's work by reporting for it.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const nodeC = nodeIdentitySchema.parse('node-c');
const tool = 'files.file:~/tool';
const recipes = 'layers/base/recipes.yaml';
const update = 'fleet/procedures/update.yaml';
const clients = { procedure: 'update', stage: 'clients' };
/** The rollout stage `clients` with a step stage after it, so that it needs all its Nodes. */
const notLast = `${clientsProcedure}  - {name: after, on: {node: node-a}, steps: [{name: s, apply: x}]}\n`;

const poll = <T>(read: () => T) => expect.poll(read, { interval: 2, timeout: 5000 });
const limitMs = 600_000;

type Agent = ReturnType<typeof agentOf>;
let folder = '';
let database: Database;
let tick = 0;
let waited = 0;
let looks = 0;
let agents: Map<NodeIdentity, Agent>;
let offline: Set<NodeIdentity>;
let refuses: Set<NodeIdentity>;
let pushes: { readonly node: NodeIdentity; readonly push: RunPush }[];
let runner: ProcedureRunner;
let onPush: ((node: NodeIdentity) => void) | undefined;

// A minute passes at each reading, so no wait after a run holds catch-up back for long.
const now = () => {
  tick += 1;
  return at(tick * 60_000);
};

beforeEach(() => {
  folder = makeScratchDirectory('hub-rollout-runner');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(async () => {
    await runner?.stop();
    database.close();
  });
  tick = 0;
  waited = 0;
  looks = 0;
  agents = new Map();
  offline = new Set();
  refuses = new Set();
  pushes = [];
  onPush = undefined;
});

function agentOf(node: NodeIdentity) {
  pairForTest(database, node, at(0));
  const reporter = nodeReporter(database, node, now);
  const report = (
    files?: Readonly<Record<string, string>>,
    extra: NonNullable<Parameters<typeof reporter.report>[0]>['extra'] = [],
  ) =>
    reporter.report({
      extra,
      formulas: allFormulas,
      ...(files !== undefined && { observed: observedFiles(files) }),
      version,
    });
  report({});
  const observe = (observed: NonNullable<NodeReport['observed']>) =>
    reporter.report({ formulas: allFormulas, observed, version });
  return { close: connect(database, node), log: reporter.log, observe, report };
}

const addNodes = (...nodes: readonly NodeIdentity[]) => {
  for (const node of nodes) {
    agents.set(node, agentOf(node));
  }
};
const goAway = (node: NodeIdentity) => {
  offline.add(node);
  agents.get(node)!.close();
};
const comeBack = (node: NodeIdentity) => {
  offline.delete(node);
  agents.get(node)!.close = connect(database, node);
};

const calls = scriptedCalls({
  answer: ({ body, name, node }) => {
    if (refuses.has(node) || name !== 'run') {
      return { body: { code: 'too_many_runs' }, kind: 'answer', status: 503 };
    }
    const push = runPushSchema.parse(body);
    onPush?.(node);
    pushes.push({ node, push });
    const operations = push.operations.map(({ id }) => id);
    const { answer } = agents
      .get(node)!
      .report(undefined, [
        { kind: 'run', payload: { event: 'accepted', operations, run: push.run } },
      ]);
    const last = 'last' in answer ? answer.last : undefined;
    return {
      body: {
        entry: { ...last, log: agents.get(node)!.log },
        outcome: 'accepted',
        run: push.run,
      },
      kind: 'answer',
      status: 202,
    };
  },
  open: (node) => !offline.has(node),
  version,
});

const locks = () => join(folder, 'push');
const pusher = () => runPusher({ calls, database, now, sleep: async () => {}, version });

function serve(checkout: string) {
  holdStalePending(database, locks(), now());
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
    pushLocks: locks(),
    pusher: pusher(),
    version,
    warn: () => {},
  });
  return runner;
}

const request = { from: undefined, inputs: new Map<string, string>(), procedure: 'update' };
const digestOf = async (checkout: string) =>
  (await composeProcedure({ checkout, database }, request)).digest;

async function start(checkout: string): Promise<ProcedureRunIdentity> {
  const digest = await digestOf(checkout);
  const answer = await runner.start({ ...request, digest });
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  return answer.run;
}

const record = (run: ProcedureRunIdentity) => procedureStore(database).get(run)!;
const reached = async (count: number) => poll(() => pushes.length).toBe(count);
const ended = async (run: ProcedureRunIdentity) => {
  await poll(() => record(run).state).not.toBe('running');
  return record(run);
};
const settled = async () => {
  const before = looks;
  await poll(() => looks).toBeGreaterThan(before + 6);
};
const status = (run: ProcedureRunIdentity) => procedureStatus(database, record(run));
const shown = (run: ProcedureRunIdentity) => describeStatus(status(run)).join('\n');
const released = () => releaseStore(database).of(clients);
const isBehind = (node: NodeIdentity) => behindStore(database).get(node) !== undefined;
const sent = (node: NodeIdentity) =>
  pushes
    .filter((each) => each.node === node)
    .map(({ push }) => push.operations.map(({ id }) => id));
const edit = (checkout: string, path: string, text: string) =>
  writeFileSync(join(checkout, path), text);

/** Reports for the Agent of `node` that its last run ended, with the files it then has. */
function finish(
  node: NodeIdentity,
  files: Readonly<Record<string, string>>,
  outcome: 'completed' | 'failed' = 'completed',
  details: Readonly<Record<string, string>> = {},
) {
  const { push } = pushes.findLast((each) => each.node === node)!;
  const { run } = push;
  const payload = (more: Record<string, JsonValue>) => ({
    kind: 'operation' as const,
    payload: { ...more, run },
  });
  return agents
    .get(node)!
    .report(files, [
      ...push.operations.flatMap(({ id: operation }) => [
        payload({ operation, status: 'working' }),
        payload({ detail: details[operation] ?? `${outcome} it`, operation, status: outcome }),
      ]),
      { kind: 'run', payload: { event: 'ended', run } },
    ]);
}

/** The Node checks in, and the Hub finishes what it is behind for. */
async function checkIn(
  checkout: string,
  node: NodeIdentity,
  files: Readonly<Record<string, string>>,
) {
  tick += 60;
  const { sent: report } = agents.get(node)!.report(files);
  const context = { checkout, database, now, pushLocks: locks(), pusher: pusher() };
  await applyFinisher({ ...context, version, warn: () => {} }).afterReport(node, report);
}

test('a rollout stage releases, sends every Node its own part at once, and completes when they match', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({ 'layers/base/files/.other': 'other' });
  let before: unknown;
  onPush = () => {
    before ??= released();
  };
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  // The release is recorded before anything is sent.
  expect(before).toHaveLength(2);
  expect(sent(nodeA)).toEqual([[tool]]);
  expect(sent(nodeB)).toEqual([[tool]]);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, { '~/tool': 'v1' });
  expect(await ended(run)).toMatchObject({ stages: [{ state: 'completed' }], state: 'completed' });
  expect(isBehind(nodeA)).toBe(false);
  expect(shown(run)).toMatch(/node-a: completed\n {4}file ~\/tool: completed, completed it/u);
  const planned = readActivity(database, nodeA).find(({ event }) => event === 'planned');
  expect(JSON.stringify(planned)).toContain('stage clients of procedure update');
});

test('a Node that matches already is sent nothing, and completes the stage', async () => {
  addNodes(nodeA, nodeB);
  agents.get(nodeA)!.report({ '~/tool': 'v1' });
  agents.get(nodeB)!.report({ '~/tool': 'v1' });
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  expect((await ended(run)).state).toBe('completed');
  expect(pushes).toEqual([]);
  expect(shown(run)).toMatch(/node-b: completed\n {4}file ~\/tool: completed, already holds/u);
});

test('a listed declaration that cannot be applied fails its Node, though nothing was sent to it', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    'layers/base/scripts.yaml': `producer: {outputs: [o], check: x, apply: y}
consumer: {inputs: {O: {step: producer, output: o}}, check: x, apply: y}
`,
    [update]: 'stages: [{name: clients, on: {node: node-a}, rollout: [{step: consumer}]}]',
  });
  serve(checkout);
  const run = await start(checkout);
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(
      /step consumer cannot be delivered to node-a: it waits for work this stage does not list/u,
    ),
    state: 'stopped',
  });
  expect(pushes).toEqual([]);
  expect(shown(run)).toMatch(
    /node-a: did not complete\n {4}step consumer: held, it waits for work/u,
  );
});

test('a listed declaration of a Node the Hub cannot plan for shows as held, with the reason', async () => {
  addNodes(nodeA, nodeB);
  agents.get(nodeB)!.report({ '~/tool': 'v1' });
  agents.get(nodeA)!.observe({
    files: { error: 'permission denied', provider: 'files', status: 'failed', summary: 'files' },
  });
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  expect((await ended(run)).state).toBe('stopped');
  expect(pushes).toEqual([]);
  expect(shown(run)).toMatch(
    /node-a: did not complete\n {4}file ~\/tool: held, .*capture of files failed/u,
  );
  expect(shown(run)).toMatch(/node-b: completed\n {4}file ~\/tool: completed, already holds/u);
});

test('each listed declaration of a part too large for one run shows as held, with its own problem first', async () => {
  addNodes(nodeA);
  const many = Array.from({ length: 513 }, (_, index) => `      "~/f${index}": {content: x}\n`);
  const checkout = clientCheckout({
    [recipes]: toolRecipe('v1', many.join('')),
    [update]: 'stages: [{name: clients, on: {node: node-a}, rollout: [{use: tool}]}]',
  });
  const directory = { exists: true, path: '~/f0', type: 'directory' };
  agents.get(nodeA)!.observe({ files: captured('files', { files: [directory] }) });
  serve(checkout);
  const run = await start(checkout);
  const { reason } = await ended(run);
  expect(pushes).toEqual([]);
  const { listed } = status(run).stages[0]!.nodes[0]!;
  expect(listed).toHaveLength(514);
  expect(new Set(listed!.map((each) => each.status))).toEqual(new Set(['held']));
  const detailOf = (name: string) => listed!.find((each) => each.name === name)?.detail;
  expect(detailOf('file ~/f1')).toBe(detailOf('file ~/tool'));
  expect(detailOf('file ~/f0')).not.toBe(detailOf('file ~/tool'));
  expect(reason).toContain(detailOf('file ~/tool'));
});

test('the record of a stopped stage, its reason and its status redact what the plan redacts', async () => {
  addNodes(nodeA, nodeB);
  const jobs = captured('jobs', { rows: [], session: true, zone: 'UTC' });
  agents.get(nodeA)!.observe({ ...observedFiles({}), jobs });
  const checkout = clientCheckout({
    'layers/base/variables.yaml': 'api-token: plain-words-9317\n',
    [recipes]: `recipes:
  data:
    inputs: [target]
    files: {"~/current": {link: "/srv/\${target}"}}
    expose: {command: {value: /usr/bin/sync, requires: ["~/current"]}}
  sync:
    inputs: [command]
    jobs: {sync: {command: "\${command}", log: ~/sync.log, schedule: {everyMinutes: 15}}}
use:
  data: {recipe: data, with: {target: "\${api-token}"}, compose: {sync: {recipe: sync, with: {command: {ref: command}}}}}
`,
    [update]: 'stages: [{name: clients, on: {node: node-a}, rollout: [{job: sync}]}]',
  });
  serve(checkout);
  const run = await start(checkout);
  const { reason, stages } = await ended(run);
  const redacted = /waits for work this stage does not list: link ~\/current to \/srv\/<redacted/u;
  expect(reason).toMatch(redacted);
  expect(shown(run)).toMatch(redacted);
  expect(JSON.stringify([reason, stages, status(run), shown(run)])).not.toContain('words-9317');
});

test('an operation that fails stops the procedure, in the last stage too, and the release stands', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, {}, 'failed');
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/clients.*file ~\/tool failed on node-b: failed it/u),
    state: 'stopped',
  });
  expect(released()).toHaveLength(2);
  expect(isBehind(nodeB)).toBe(false);
});

test('a stage that stops before it is sent releases nothing', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({ [update]: notLast });
  serve(checkout);
  const lock = takePushLock(locks(), nodeB)!;
  const run = await start(checkout);
  await poll(() => record(run).stages[0]?.state).toBe('waiting');
  await settled();
  // The edit lands while the stage waits, after its comparison with the folder.
  edit(checkout, recipes, toolRecipe('v2'));
  lock.release();
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/file ~\/tool of stage clients changed on node-a/u),
    state: 'stopped',
  });
  expect(released()).toBeUndefined();
  expect(pushes).toEqual([]);
});

test('a stage that is not the last waits for all its Nodes, and stops without them', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({ [update]: notLast });
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  goAway(nodeB);
  finish(nodeA, { '~/tool': 'v1' });
  await settled();
  waited += limitMs;
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/node-b went away/u),
    state: 'stopped',
  });
  expect(isBehind(nodeB)).toBe(false);
});

test('the start of a stage that is not the last refuses a Node that is not Ready', async () => {
  addNodes(nodeA, nodeB);
  goAway(nodeB);
  const checkout = clientCheckout({ [update]: notLast });
  serve(checkout);
  await expect(start(checkout)).rejects.toThrow(/node-b is not Ready/u);
});

const setup = 'scripts.step:setup';

/** A run of `node` with the step `setup`, which works now. Gives what reports its end as unknown. */
function workingScript(node: NodeIdentity) {
  const run = newRunIdentity();
  const script = { formula: 'scripts.step', formulaVersion: 2, id: setup, inputs: {} };
  const operations = [{ ...script, attended: false, barrier: false, requires: [] }];
  const { log, report } = agents.get(node)!;
  runStore(database).recordPending(node, run, log, operations, now());
  const entry = (payload: Record<string, JsonValue>) => ({
    kind: 'operation' as const,
    payload: { ...payload, operation: setup, run },
  });
  report(undefined, [
    { kind: 'run', payload: { event: 'accepted', operations: [setup], run } },
    entry({ status: 'working' }),
  ]);
  return () =>
    report(undefined, [
      entry({ detail: 'may still run', interrupted: true, status: 'failed' }),
      { kind: 'run', payload: { event: 'ended', run } },
    ]);
}

const withSetup = () =>
  clientCheckout({
    'layers/base/scripts.yaml': 'setup: {check: test -e done, apply: touch done}\n',
  });

test('a Node that missed the last stage over an unknown outcome is not caught up until an operator applies', async () => {
  addNodes(nodeA, nodeB);
  const checkout = withSetup();
  serve(checkout);
  workingScript(nodeB)();
  goAway(nodeB);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
  expect(behindStore(database).get(nodeB)?.reason).toBe('unreached');
  comeBack(nodeB);
  await checkIn(checkout, nodeB, {});
  expect(sent(nodeB)).toEqual([]);
  expect(behindStore(database).get(nodeB)?.detail).toContain(`The outcome of ${setup}`);
});

test('an outcome that becomes unknown after the approval is not released by the stage that leaves its Node out', async () => {
  addNodes(nodeA, nodeB);
  const checkout = withSetup();
  serve(checkout);
  refuses.add(nodeB);
  const run = await start(checkout);
  await reached(1);
  await settled();
  workingScript(nodeB)();
  await settled();
  finish(nodeA, { '~/tool': 'v1' });
  expect((await ended(run)).reason).toContain(`an unknown outcome, of ${setup}`);
  expect(behindStore(database).get(nodeB)?.reason).toBe('unreached');
  refuses.clear();
  await checkIn(checkout, nodeB, {});
  expect(sent(nodeB)).toEqual([]);
});

const failed = (id: string, outcomeUnknown: boolean): RecordedOperation => ({
  attended: false,
  barrier: false,
  detail: outcomeUnknown ? 'it may still run' : 'exit 1',
  formula: id.split(':')[0]!,
  formulaVersion: 1,
  id,
  neverRan: false,
  outcomeUnknown,
  requires: [],
  status: 'failed',
  statusAt: at(0),
  statusOccurredAt: undefined,
});

test('the reason of a stopped stage names an unknown outcome before another failure', () => {
  const operations = [failed('files.file:~/a', false), failed(setup, true)];
  expect(describePartFailure([], { node: nodeB, operations }, null)).toMatch(
    /^the outcome of scripts.step:setup on node-b is unknown: it may still run. Check node-b/u,
  );
});

test('the last stage finishes without a Node that is not Ready, which catches up with no other command', async () => {
  addNodes(nodeA, nodeB);
  goAway(nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
  expect(isBehind(nodeB)).toBe(true);
  expect(status(run).catchUp).toEqual([nodeB]);
  expect(shown(run)).toMatch(/node-b: still has to catch up[^]*Still to catch up: node-b\./u);
  comeBack(nodeB);
  await checkIn(checkout, nodeB, {});
  expect(sent(nodeB)).toEqual([[tool]]);
  finish(nodeB, { '~/tool': 'v1' });
  await checkIn(checkout, nodeB, { '~/tool': 'v1' });
  expect(isBehind(nodeB)).toBe(false);
  expect(status(run).catchUp).toEqual([]);
  expect(shown(run)).toMatch(/node-b: caught up/u);
});

test('the status of the guide’s example reads as docs/procedures.md shows it', async () => {
  addNodes(nodeA, nodeB, nodeC);
  goAway(nodeC);
  const checkout = guideCheckout();
  agents.get(nodeB)!.observe(await guideClient(checkout, 'node-b'));
  serve(checkout);
  const guide = { ...request, from: 'clients', procedure: 'update-service' };
  const { digest } = await composeProcedure({ checkout, database }, guide);
  const answer = await runner.start({ ...guide, digest });
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  await reached(1);
  finish(nodeB, {}, 'completed', {
    'files.file:~/service-client.conf': 'wrote 15 bytes',
    'packages.item:apt:service-tools': 'ran apt-get install --no-remove service-tools=2.4.0-1',
  });
  await ended(answer.run);
  expect(`${shown(answer.run)}\n`).toContain(
    guideBlock('Stage clients: completed\n  node-b: completed\n    file'),
  );
});

test('the last stage does not wait for a Node that is busy', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const other = crypto.randomUUID();
  const { log } = agents.get(nodeB)!;
  const change = {
    attended: false,
    barrier: false,
    formula: 'x',
    formulaVersion: 1,
    id: 'x:y',
    inputs: {},
    requires: [],
  };
  runStore(database).recordPending(nodeB, other as never, log, [change], now());
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
  expect(behindStore(database).get(nodeB)?.reason).toBe('run-in-progress');
});

test('a Node that goes away during the last stage has the usual time, and is then left to catch up', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  finish(nodeA, { '~/tool': 'v1' });
  goAway(nodeB);
  await settled();
  waited += limitMs - 1;
  await settled();
  expect(record(run).state).toBe('running');
  waited += 1;
  expect((await ended(run)).state).toBe('completed');
  expect(runsToEnd(database)(nodeB)).toHaveLength(1);
  expect(status(run).catchUp).toEqual([nodeB]);
  // Its Agent ended the run before any of it started.
  comeBack(nodeB);
  finish(nodeB, {}, 'failed');
  await checkIn(checkout, nodeB, {});
  expect(sent(nodeB)).toEqual([[tool], [tool]]);
});

test('a Node the last stage never reached is left to catch up when another Node fails the stage', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  refuses.add(nodeB);
  const run = await start(checkout);
  await reached(1);
  goAway(nodeB);
  finish(nodeA, {}, 'failed');
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/failed on node-a.*the stage never reached node-b/u),
    state: 'stopped',
  });
  expect(status(run).catchUp).toEqual([nodeB]);
  expect([isBehind(nodeA), isBehind(nodeB)]).toEqual([false, true]);
  expect(sent(nodeB)).toEqual([]);
  refuses.clear();
  comeBack(nodeB);
  await checkIn(checkout, nodeB, {});
  expect(sent(nodeB)).toEqual([[tool]]);
});

type End = (hub: Database, node: NodeIdentity) => void;
const endings: readonly (readonly [string, End])[] = [
  ['paired again', (hub, node) => void pairForTest(hub, node, now())],
  ['revoked', (hub, node) => void nodeCredentials(hub).revoke(node, now())],
];

test.each(endings)(
  'a Node the last stage never reached is left to catch up when another Node of it is %s',
  async (_word, end) => {
    addNodes(nodeA, nodeB);
    const checkout = clientCheckout();
    serve(checkout);
    refuses.add(nodeB);
    const run = await start(checkout);
    await reached(1);
    goAway(nodeB);
    end(database, nodeA);
    expect((await ended(run)).state).toBe('stopped');
    expect(status(run).catchUp).toEqual([nodeB]);
    expect(shown(run)).toContain('Still to catch up: node-b.');
    expect([isBehind(nodeA), isBehind(nodeB)]).toEqual([false, true]);
    refuses.clear();
    comeBack(nodeB);
    await checkIn(checkout, nodeB, {});
    expect(sent(nodeB)).toEqual([[tool]]);
    // The Node whose pairing ended gets nothing more.
    await checkIn(checkout, nodeA, {});
    expect(sent(nodeA)).toEqual([[tool]]);
  },
);

test.each(endings)(
  'a Node that had the last stage and not ended it catches up when another is %s, also from another process',
  async (_word, end) => {
    addNodes(nodeA, nodeB);
    const checkout = clientCheckout();
    serve(checkout);
    const run = await start(checkout);
    await reached(2);
    goAway(nodeB);
    await runner.stop();
    const other = openExistingDatabase(join(folder, 'hub.db'));
    end(other, nodeA);
    other.close();
    expect(record(run)).toMatchObject({ stages: [{ state: 'stopped' }], state: 'stopped' });
    expect([isBehind(nodeA), isBehind(nodeB)]).toEqual([false, true]);
    expect(status(run).catchUp).toEqual([nodeB]);
    expect(runsToEnd(database)(nodeB)).toHaveLength(1);
    // Its Agent ended the run before any of it started.
    comeBack(nodeB);
    finish(nodeB, {}, 'failed');
    await checkIn(checkout, nodeB, {});
    expect(sent(nodeB)).toEqual([[tool], [tool]]);
  },
);

test.each(endings)(
  'a Node of the last stage that finished or failed is not left out when another is %s',
  async (_word, end) => {
    addNodes(nodeA, nodeB, nodeC);
    const checkout = clientCheckout({
      'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [client]\n',
    });
    serve(checkout);
    const run = await start(checkout);
    await reached(3);
    finish(nodeB, { '~/tool': 'v1' });
    finish(nodeC, {}, 'failed');
    end(database, nodeA);
    await ended(run);
    expect(status(run).catchUp).toEqual([]);
    expect([nodeA, nodeB, nodeC].map(isBehind)).toEqual([false, false, false]);
  },
);

test.each(endings)(
  'a Node that already matched the last stage, which sent it nothing, is not left out when another is %s',
  async (_word, end) => {
    addNodes(nodeA, nodeB);
    agents.get(nodeB)!.report({ '~/tool': 'v1' });
    const checkout = clientCheckout();
    serve(checkout);
    const run = await start(checkout);
    await reached(1);
    await poll(() => record(run).stages[0]!.nodes[1]!.part?.sends).toBe(false);
    end(database, nodeA);
    await ended(run);
    expect(status(run)).toMatchObject({
      catchUp: [],
      stages: [{ nodes: [{}, { outcome: 'completed' }] }],
    });
    expect(isBehind(nodeB)).toBe(false);
  },
);

test.each(endings)(
  'the status names no catch-up for a Node that missed the last stage and was then %s',
  async (word, end) => {
    addNodes(nodeA, nodeB);
    goAway(nodeB);
    const checkout = clientCheckout();
    serve(checkout);
    const run = await start(checkout);
    await reached(1);
    finish(nodeA, { '~/tool': 'v1' });
    await ended(run);
    end(database, nodeB);
    expect(status(run).catchUp).toEqual([]);
    expect(shown(run)).toContain('node-b: missed the stage, and is sent nothing until you apply');
    expect(shown(run)).not.toContain('Still to catch up');
    if (word === 'revoked') {
      return;
    }
    comeBack(nodeB);
    await checkIn(checkout, nodeB, {});
    expect(sent(nodeB)).toEqual([]);

    const context = { checkout, database, now, pushLocks: locks(), pusher: pusher() };
    const planned = await planNode(context, nodeB, 'operator', {});
    if (planned.kind === 'refused') {
      throw new Error(JSON.stringify(planned.refusal));
    }
    await applyPlan(context, planned.plan);
    expect(shown(run)).toContain('node-b: still has to catch up');
    finish(nodeB, { '~/tool': 'v1' });
    await checkIn(checkout, nodeB, { '~/tool': 'v1' });
    expect(shown(run)).toContain('node-b: caught up');
  },
);

test('a Node the last stage can no longer be sent to, after an edit, is left to catch up', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  refuses.add(nodeB);
  onPush = () => {
    edit(checkout, recipes, toolRecipe('v2'));
  };
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/tool': 'v1' });
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/file ~\/tool of stage clients changed on node-a/u),
    state: 'stopped',
  });
  expect(status(run).catchUp).toEqual([nodeB]);
  expect(sent(nodeB)).toEqual([]);
});

test('a machine that is not paired yet is skipped and named, and takes the release as a Node', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [client]\n',
  });
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
  expect(status(run).catchUp).toEqual([nodeC]);
  expect(shown(run)).toMatch(/node-c: skipped, it was not paired/u);
  expect(released()?.map(({ node }) => node)).toEqual([nodeA, nodeB, nodeC]);
  expect(isBehind(nodeC)).toBe(false);
});

test('a last stage none of whose Nodes is Ready still releases, and completes', async () => {
  addNodes(nodeA, nodeB);
  goAway(nodeA);
  goAway(nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  expect((await ended(run)).state).toBe('completed');
  expect(released()).toHaveLength(2);
  expect(status(run).catchUp).toEqual([nodeA, nodeB]);
});

test('a last stage’s Node with a network recovery hold still stops it, and nothing is released', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    [update]: `stages:\n  - {name: first, on: {node: node-a}, steps: [{name: s, apply: x}]}\n${clientsProcedure.replace('stages:\n', '')}`,
  });
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  failedNetworkChange(database, nodeB, now());
  finish(nodeA, {});
  expect((await ended(run)).reason).toMatch(/node-b.*verify-network node-b/u);
  expect(released()).toBeUndefined();
});

test('a Hub that restarts between the release and the send sends each Node its part, under that release', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  // The Hub dies before either push arrives.
  refuses.add(nodeA).add(nodeB);
  const run = await start(checkout);
  await poll(() => released()).toHaveLength(2);
  await runner.stop();
  const first = released();
  refuses.clear();
  serve(checkout);
  runner.resume();
  await reached(2);
  expect(released()).toEqual(first);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
});

test('a Hub that restarts during a rollout stage sends nothing twice', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout();
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  await runner.stop();
  serve(checkout);
  runner.resume();
  await settled();
  expect(pushes).toHaveLength(2);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, { '~/tool': 'v1' });
  expect((await ended(run)).state).toBe('completed');
});

test('a part the stage removes is taken away where a use dropped it, and shown', async () => {
  addNodes(nodeA, nodeB);
  const scripts = 'steps: {install: {check: test -f x, apply: touch x}}';
  const withStep = `recipes: {tool: {files: {"~/tool": {content: v1}}, ${scripts}}}\nuse: {tool: {recipe: tool}}\n`;
  const checkout = clientCheckout({ [recipes]: withStep });
  serve(checkout);
  const first = await start(checkout);
  await reached(2);
  finish(nodeA, { '~/tool': 'v1' });
  finish(nodeB, { '~/tool': 'v1' });
  await ended(first);
  edit(checkout, recipes, toolRecipe('v2'));
  const second = await start(checkout);
  await reached(4);
  expect(released()?.filter(({ thing }) => thing === 'scripts.step:tool.install')).toMatchObject([
    { node: 'node-a', text: null },
    { node: 'node-b', text: null },
  ]);
  finish(nodeA, { '~/tool': 'v2' });
  finish(nodeB, { '~/tool': 'v2' });
  expect((await ended(second)).state).toBe('completed');
});

test('a part the stage removes is in the digest, and in the status and the reason by its name', async () => {
  addNodes(nodeA);
  const job = '{command: /usr/bin/true, log: "~/job.log", schedule: {everyMinutes: 15}}';
  const withJob = toolRecipe('v1', `    jobs: {old-report: ${job}}\n`);
  const checkout = clientCheckout({
    [recipes]: withJob,
    [update]: 'stages: [{name: clients, on: {node: node-a}, rollout: [{use: tool}]}]',
  });
  const { jobs } = await composeNode(checkout, nodeA);
  agents.get(nodeA)!.observe({
    ...observedFiles({ '~/tool': 'v1' }),
    jobs: captured('jobs', {
      rows: [
        {
          digest: jobDigest(jobs!.get('old-report')!),
          installation: crypto.randomUUID(),
          installedAt: at(0),
          name: 'old-report',
          registered: true,
          schedule: { everyMinutes: 15 },
          system: false,
        },
      ],
      session: true,
      zone: 'UTC',
    }),
  });
  edit(checkout, recipes, toolRecipe('v1'));
  const neverHadIt = await digestOf(checkout);
  edit(checkout, recipes, withJob);
  serve(checkout);
  const first = await start(checkout);
  expect((await ended(first)).state).toBe('completed');
  edit(checkout, recipes, toolRecipe('v1'));
  /** The digest as the comparison with the folder makes it for a run already recorded. */
  const digestFor = async (identity: typeof first) =>
    (
      await composeProcedure({ checkout, database }, request, {
        earlier: [],
        identity,
        machines: [],
      })
    ).digest;
  // Nothing was recorded before either, so only what the stage released sets them apart.
  expect(await digestFor(first)).not.toBe(neverHadIt);
  const approved = await digestOf(checkout);
  const run = await start(checkout);
  await reached(1);
  // The stage's own release leaves the approval as it is.
  expect(await digestFor(run)).toBe(approved);
  finish(nodeA, { '~/tool': 'v1' }, 'failed');
  expect((await ended(run)).reason).toContain('job old-report failed on node-a');
  expect(shown(run)).toMatch(
    /node-a: did not complete\n[^]* {4}job old-report: failed, failed it/u,
  );
});

const install = 'scripts.step:tool.install';
/** Every client matches the use the last stage lists, and the stage before it runs on node-a alone. */
async function mixedStages(first: string) {
  addNodes(nodeA, nodeB);
  const steps = '{install: {check: test -f x, apply: touch x}}';
  const checkout = clientCheckout({
    [recipes]: toolRecipe('v1', `    steps: ${steps}\n`),
    [update]: `stages:\n  - {name: first, on: {node: node-a}, ${first}}\n${clientsProcedure.replace('stages:\n', '')}`,
  });
  for (const node of [nodeA, nodeB]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one report after another.
    const { scripts } = await composeNode(checkout, node);
    const observed = {
      ...observedFiles({ '~/tool': 'v1' }),
      ...observedSteps([...scripts.values()]),
    };
    agents.get(node)!.observe(observed);
  }
  serve(checkout);
  return checkout;
}

test('a rollout stage sends each listed step to a Node that an earlier stage selects, and its plan shows each', async () => {
  const checkout = await mixedStages('steps: [{name: s, apply: x}]');
  const { stages } = await planProcedure({ checkout, database, version }, request);
  expect(stages[1]?.nodes).toMatchObject([
    {
      listed: [
        { changes: [], name: 'file ~/tool' },
        {
          changes: [{ description: expect.stringMatching(/^check tool\.install and run apply/u) }],
          name: 'step tool.install',
        },
      ],
      node: nodeA,
    },
    { listed: [{ changes: [] }, { changes: [] }], node: nodeB },
  ]);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/tool': 'v1' });
  await reached(2);
  // The file is as the Node captured it when the first stage ended, so it needs nothing.
  expect(sent(nodeA)).toEqual([['procedures.step:update.first.s'], [install]]);
  expect(sent(nodeB)).toEqual([]);
  finish(nodeA, { '~/tool': 'v1' }, 'completed', { [install]: 'already holds' });
  expect((await ended(run)).state).toBe('completed');
  expect(shown(run)).toContain('step tool.install: completed, already holds');
});

test('a run that starts at a rollout stage sends the listed steps, though it skips the earlier stage', async () => {
  const checkout = await mixedStages('steps: [{name: s, apply: x}]');
  const from = { ...request, from: 'clients' };
  const { digest } = await composeProcedure({ checkout, database }, from);
  expect(await runner.start({ ...from, digest })).toMatchObject({ outcome: 'started' });
  await reached(1);
  expect(sent(nodeA)).toEqual([[install]]);
  expect(sent(nodeB)).toEqual([]);
});

const packages = 'layers/base/packages.yaml';
const pinned = (pin: string, more = '') =>
  `apt: {elevation: user}\nitems: [{manager: apt, name: service-tools, version: ${pin}}${more}]\n`;
const listsPackage = clientsProcedure.replace('use: tool', 'package: "apt:service-tools"');

/** node-a and node-b have captured their packages, and then the version of the listed one is edited. */
async function editedPackage(procedure: string) {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    [packages]: pinned('2.4.0-1'),
    [recipes]: '',
    [update]: procedure,
  });
  await capturePackages(checkout, nodeA, nodeB);
  edit(checkout, packages, pinned('2.5.0-1'));
  return checkout;
}
/** The Nodes check in with a capture under the packages the folder has now. */
async function capturePackages(checkout: string, ...nodes: readonly NodeIdentity[]) {
  for (const node of nodes) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one report after another.
    agents.get(node)!.observe(await observedPackages(checkout, node));
  }
}
const servicePackage = 'packages.item:apt:service-tools';

test('a stage that lists a package waits for a Node whose package capture is from before an edit', async () => {
  const checkout = await editedPackage(listsPackage + notLast.slice(clientsProcedure.length));
  serve(checkout);
  const run = await start(checkout);
  await poll(() => record(run).stages[0]?.state).toBe('waiting');
  await settled();
  expect(released()).toBeUndefined();
  // An edit to an unlisted package during the wait makes the captures old again.
  edit(checkout, packages, pinned('2.5.0-1', ', {manager: apt, name: other}'));
  await capturePackages(checkout, nodeA);
  await settled();
  expect(released()).toBeUndefined();
  await capturePackages(checkout, nodeB);
  await reached(2);
  expect(sent(nodeA)).toEqual([[servicePackage]]);
  expect(released()).toHaveLength(2);
});

test('a stage that waits for a package capture that never comes stops, and releases nothing', async () => {
  const checkout = await editedPackage(listsPackage + notLast.slice(clientsProcedure.length));
  serve(checkout);
  const run = await start(checkout);
  await settled();
  waited += limitMs;
  expect((await ended(run)).reason).toMatch(
    /Stage clients did not start.*node-a had not captured its packages since the folder changed them/u,
  );
  expect(released()).toBeUndefined();
});

test('a released stage sends a Node its part after a Hub restart only once its package capture is current', async () => {
  const checkout = await editedPackage(listsPackage + notLast.slice(clientsProcedure.length));
  await capturePackages(checkout, nodeA, nodeB);
  serve(checkout);
  refuses.add(nodeA).add(nodeB);
  const run = await start(checkout);
  await poll(() => released()).toHaveLength(2);
  await runner.stop();
  refuses.clear();
  edit(checkout, packages, pinned('2.5.0-1', ', {manager: apt, name: other}'));
  await capturePackages(checkout, nodeA);
  serve(checkout);
  runner.resume();
  await reached(1);
  await settled();
  expect(sent(nodeB)).toEqual([]);
  expect(record(run).state).toBe('running');
  await capturePackages(checkout, nodeB);
  await reached(2);
  expect(sent(nodeB)).toEqual([[servicePackage]]);
});

test('the last stage leaves a Node whose package capture is from before an edit to catch up', async () => {
  const checkout = await editedPackage(listsPackage);
  await capturePackages(checkout, nodeB);
  serve(checkout);
  const run = await start(checkout);
  await reached(1);
  expect(sent(nodeB)).toEqual([[servicePackage]]);
  finish(nodeB, {});
  expect((await ended(run)).state).toBe('completed');
  expect(status(run).catchUp).toEqual([nodeA]);
  expect(isBehind(nodeA)).toBe(true);
  await capturePackages(checkout, nodeA);
  await checkIn(checkout, nodeA, {});
  expect(sent(nodeA)).toEqual([[servicePackage]]);
});

test('a listed declaration that cannot be applied stops the last stage, though its Node went away', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    [recipes]: toolRecipe('v1', '      "~/blocked": {content: v1}\n'),
  });
  const directory = { exists: true, path: '~/blocked', type: 'directory' };
  agents.get(nodeB)!.observe({ files: captured('files', { files: [directory] }) });
  serve(checkout);
  const run = await start(checkout);
  await reached(2);
  expect(sent(nodeB)).toEqual([[tool]]);
  finish(nodeA, { '~/blocked': 'v1', '~/tool': 'v1' });
  goAway(nodeB);
  await settled();
  waited += limitMs;
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(
      /node-b went away.*file ~\/blocked cannot be delivered to node-b: a directory is at/u,
    ),
    state: 'stopped',
  });
  expect(status(run).catchUp).toEqual([]);
  expect(isBehind(nodeB)).toBe(false);
});

test('a Node the last stage could not send its part to is not left out when the part had a problem', async () => {
  addNodes(nodeA, nodeB);
  const checkout = clientCheckout({
    [recipes]: toolRecipe('v1', '      "~/blocked": {content: v1}\n'),
  });
  const directory = { exists: true, path: '~/blocked', type: 'directory' };
  agents.get(nodeB)!.observe({ files: captured('files', { files: [directory] }) });
  serve(checkout);
  refuses.add(nodeB);
  const run = await start(checkout);
  await reached(1);
  finish(nodeA, { '~/blocked': 'v1', '~/tool': 'v1' });
  goAway(nodeB);
  await settled();
  waited += limitMs;
  expect((await ended(run)).state).toBe('stopped');
  expect(isBehind(nodeB)).toBe(false);
});
