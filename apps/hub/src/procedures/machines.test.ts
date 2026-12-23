import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at } from '../apply/fixture.js';
import { attemptWork, stepsInPlace } from '../database/attempts.js';
import type { MachineChoice } from '../database/attempts.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { procedureStore } from '../database/procedures.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { connect, procedureCheckout, procedureFormulas, readyNode, stoppedRun } from './fixture.js';
import { composeProcedure, describeProcedurePlan, planProcedure } from './plan.js';
import { composeRollback, describeRollbackPlan, planRollback } from './rollback-plan.js';
import { procedureRunner } from './runner.js';

// What an attempt means for a Node whose pairing ended since: docs/procedures.md, "When a Node was
// paired again since". The attempt has `install` of stage `server` in place on node-a.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const server = `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps:
      - {name: install, apply: install, down: uninstall}
  - name: clients
    on: {tag: client}
    steps:
      - {name: install, apply: install, down: uninstall}
`;

let folder = '';
let database: Database;
let agents: Record<'a' | 'b', ReturnType<typeof readyNode>>;
let checkout = '';
let clock = 0;
const now = () => at(clock);

beforeEach(() => {
  clock = 0;
  folder = makeScratchDirectory('hub-machines');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(() => database.close());
  agents = { a: readyNode(database, nodeA, { now }), b: readyNode(database, nodeB, { now }) };
  checkout = procedureCheckout({ 'fleet/procedures/update.yaml': server });
});

const says = (machine: MachineChoice, node = nodeA) => new Map([[node, machine]]);
const request = (over: { from?: string; machines?: ReturnType<typeof says> } = {}) => ({
  from: undefined,
  inputs: new Map([['version', '2.4.0']]),
  procedure: 'update',
  ...over,
});
const settings = () => ({ checkout, database, version });

/** Pairs `node` again at `now` and has the Agent that is paired then report and connect. */
function pairAgain(node: typeof nodeA, offsetMs = 10) {
  clock = offsetMs;
  pairForTest(database, node, now());
  (node === nodeA ? agents.a : agents.b).report({ formulas: procedureFormulas, version });
  connect(database, node);
}

function serve() {
  const sent: string[] = [];
  const calls = scriptedCalls({
    answer: ({ node }) => {
      sent.push(node);
      return { body: { code: 'too_many_runs' }, kind: 'answer', status: 503 };
    },
    version,
  });
  const runner = procedureRunner({
    checkout,
    database,
    now,
    pollMs: 2,
    pushLocks: join(folder, 'push'),
    pusher: runPusher({ calls, database, now, sleep: async () => {}, version }),
    version,
    warn: () => {},
  });
  onTestFinished(async () => runner.stop());
  return { runner, sent };
}

test('work from an earlier pairing is told from new work, also when the clock went back between them', () => {
  const run = stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  expect(stepsInPlace(database, run)).toEqual([{ node: nodeA, stage: 'server', step: 'install' }]);
  // The Hub's clock was set back to before the run started.
  pairAgain(nodeA, -60_000);
  expect(attemptWork(database, run)).toEqual({
    inPlace: [{ earlierPairing: true, node: nodeA, stage: 'server', step: 'install' }],
    pairedSince: new Set([nodeA]),
  });
});

test('a rollback plan asks of the machine, and its digest binds the answer and the pairing', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  const before = await planRollback(settings(), 'update');
  expect(before.warnings.join('\n')).not.toContain('--machine');
  pairAgain(nodeA);

  const asks = await planRollback(settings(), 'update');
  expect(asks.warnings[0]).toMatch(
    /^node-a was paired again or revoked after.*--machine node-a=same or --machine node-a=new/u,
  );
  const same = await planRollback(settings(), 'update', says('same'));
  expect(same.digest).not.toBe(asks.digest);
  expect(same.stages).toEqual(asks.stages);
  expect(describeRollbackPlan(same).join('\n')).toContain('node-a: still the same machine');

  pairAgain(nodeA, 12);
  expect((await planRollback(settings(), 'update', says('same'))).digest).not.toBe(same.digest);
});

test('a rollback leaves the work of a machine that was replaced and takes back the rest', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  stoppedRun(database, nodeB, agents.b, { applied: ['install'], stage: 'clients' });
  pairAgain(nodeA);
  const plan = await planRollback(settings(), 'update', says('new'));
  expect(plan.stages.map(({ name, nodes }) => [name, nodes.map(({ node }) => node)])).toEqual([
    ['clients', [nodeB]],
  ]);
  expect(plan.left).toEqual([
    { action: true, node: nodeA, stage: 'server', step: 'install', why: 'new-machine' },
  ]);
  const { runner, sent } = serve();
  const answer = await runner.startRollback({
    digest: plan.digest,
    machines: says('new'),
    procedure: 'update',
  });
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  await runner.stop();
  expect(new Set(sent)).toEqual(new Set([nodeB]));
  // What the operator said stays said: only the work on node-b is still in place.
  const { attempt } = procedureStore(database).getRollback(answer.run)!;
  expect(attemptWork(database, attempt)).toEqual({
    inPlace: [{ node: nodeB, stage: 'clients', step: 'install' }],
    pairedSince: new Set(),
  });
});

test('neither a run nor a rollback starts before the operator says which machine it is', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  pairAgain(nodeA);
  const { runner, sent } = serve();
  const refusal = {
    outcome: 'refused',
    problems: [expect.stringContaining('--machine node-a=same')],
  };
  const run = await composeProcedure(settings(), request());
  expect(await runner.start({ ...request(), digest: run.digest })).toEqual(refusal);
  const rollback = await composeRollback(settings(), 'update');
  expect(await runner.startRollback({ digest: rollback.digest, procedure: 'update' })).toEqual(
    refusal,
  );
  // The choice is no part of the plan that was reviewed.
  expect(
    await runner.start({ ...request({ machines: says('same') }), digest: run.digest }),
  ).toEqual({ outcome: 'plan-changed' });
  expect(sent).toEqual([]);
  expect(procedureStore(database).running()).toEqual([]);
});

test('a run on a new machine has nothing in place there, and warns of the stages it leaves out', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  pairAgain(nodeA);
  const same = await planProcedure(settings(), request({ machines: says('same') }));
  expect(same.inPlace?.stages.map(({ name }) => name)).toEqual(['server']);
  const fresh = await planProcedure(settings(), request({ machines: says('new') }));
  expect(fresh.inPlace).toEqual({
    left: [{ action: true, node: nodeA, stage: 'server', step: 'install', why: 'new-machine' }],
    stages: [],
  });
  const later = await planProcedure(
    settings(),
    request({ from: 'clients', machines: says('new') }),
  );
  expect(describeProcedurePlan(later).join('\n')).toContain(
    'This run leaves out server, which may not have run on node-a since it became a new machine.',
  );
});

test.each(['same', 'new'] as const)(
  'a run approved for the %s machine starts, and stays approved at its next look at the folder',
  async (machine) => {
    stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
    pairAgain(nodeA);
    const { runner, sent } = serve();
    const asked = request({ machines: says(machine) });
    const { digest } = await composeProcedure(settings(), asked);
    const answer = await runner.start({ ...asked, digest });
    if (answer.outcome !== 'started') {
      throw new Error(JSON.stringify(answer));
    }
    // It compares the folder with the approval before it sends anything.
    await expect.poll(() => sent).toContain(nodeA);
    expect(procedureStore(database).get(answer.run)).toMatchObject({
      machines: [{ machine, node: nodeA }],
      state: 'running',
    });
  },
);

test('a Node that the run does not act on asks nothing, and one that needs no answer takes none', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  const message = 'worked on no Node of that name that was paired again';
  await expect(composeProcedure(settings(), request({ machines: says('same') }))).rejects.toThrow(
    message,
  );
  // node-b had no work of the attempt when it was paired again.
  pairAgain(nodeB);
  expect((await composeProcedure(settings(), request())).undecided).toEqual([]);
  await expect(composeRollback(settings(), 'update', says('new', nodeB))).rejects.toThrow(message);
});

test('a revoked Node can be left out of the rollback of the others', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  stoppedRun(database, nodeB, agents.b, { applied: ['install'], stage: 'clients' });
  nodeCredentials(database).revoke(nodeA, at(10));
  expect((await composeRollback(settings(), 'update')).undecided).toEqual([nodeA]);
  const { warnings } = await planRollback(settings(), 'update', says('new'));
  expect(warnings).toEqual([expect.stringMatching(/^node-a: a new machine/u)]);
});

test('a pairing that changes while a start reads the folder starts nothing', async () => {
  stoppedRun(database, nodeA, agents.a, { applied: ['install'], stage: 'server' });
  const { runner, sent } = serve();
  const run = await composeProcedure(settings(), request());
  const starting = runner.start({ ...request(), digest: run.digest });
  pairAgain(nodeA);
  expect(await starting).toEqual({ outcome: 'plan-changed' });
  const machines = says('same');
  const { digest } = await composeRollback(settings(), 'update', machines);
  const rollingBack = runner.startRollback({ digest, machines, procedure: 'update' });
  pairAgain(nodeA, 12);
  expect(await rollingBack).toEqual({ outcome: 'plan-changed' });
  expect(sent).toEqual([]);
  expect(procedureStore(database).running()).toEqual([]);
});
