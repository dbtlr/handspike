import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { runPushSchema } from '@handspike/api/run.js';
import type { RunPush } from '@handspike/api/run.js';
import type { FailureChoice } from '@handspike/engine/fleet/procedures.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { at } from '../apply/fixture.js';
import { holdStalePending, takePushLock } from '../apply/push-lock.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { readActivity } from '../database/activity.js';
import { stepsInPlace } from '../database/attempts.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { advanceBarrier, networkHold } from '../database/network-hold.js';
import { openDatabase, openExistingDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { procedureStore, runsToEnd } from '../database/procedures.js';
import type { ProcedureRunIdentity } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { failedNetworkChange } from '../network/fixture.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import type { SentCall } from '../runs/scripted-calls.js';
import { failAfterRaisePoint } from '../store/raise-points.fixture.js';
import { readState } from '../store/state.js';
import { readTrustFile, trustFilePath } from '../store/trust-file.js';
import {
  procedureCheckout,
  procedureFormulas,
  readyNode,
  stoppedRun,
  updateProcedure,
} from './fixture.js';
import { composeProcedure } from './plan.js';
import { planRollback } from './rollback-plan.js';
import { procedureRunner } from './runner.js';
import type { ProcedureRunner } from './runner.js';
import type { StartAnswer } from './start.js';

// The run of a procedure in the serving Hub: docs/procedures.md, "Run it", over a real database
// with scripted Agents. A test ends an Agent's work by reporting for it.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const nodeC = nodeIdentitySchema.parse('node-c');

/** Polls at the runner's own pace. */
const poll = <T>(read: () => T) => expect.poll(read, { interval: 2, timeout: 5000 });

let folder = '';
let database: Database;
let tick = 0;
// The Hub's clock, which moves at each reading, so no two reports are heard at one time.
const now = () => {
  tick += 10;
  return at(tick);
};

// The clock the runner measures its waits by, which only a test moves, and how often it looked.
let waited = 0;
let looks = 0;
const limitMs = 600_000;

let agents: Map<NodeIdentity, ReturnType<typeof readyNode>>;
let offline: Set<NodeIdentity>;
/** What the Agent answers a call with in place of accepting it. */
let onCall:
  | ((call: SentCall) => { body: JsonValue; status: number } | 'no-answer' | undefined)
  | undefined;
let pushes: { readonly node: NodeIdentity; readonly push: RunPush }[];
let runner: ProcedureRunner;
let warnings: string[];

beforeEach(() => {
  folder = makeScratchDirectory('hub-procedure-runner');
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
  onCall = undefined;
  pushes = [];
  warnings = [];
});

const addNode = (node: NodeIdentity) =>
  agents.set(node, readyNode(database, node, { now, version }));

const locks = () => join(folder, 'push');

const accept = (node: NodeIdentity, push: RunPush) => {
  const { answer } = agents.get(node)!.report({
    extra: [
      {
        kind: 'run',
        payload: {
          event: 'accepted',
          operations: push.operations.map(({ id }) => id),
          run: push.run,
        },
      },
    ],
  });
  const entry = 'last' in answer && answer.last ? answer.last : undefined;
  return {
    body: {
      entry: { ...entry, log: agents.get(node)!.log },
      outcome: 'accepted',
      run: push.run,
    },
    kind: 'answer' as const,
    status: 202,
  };
};

const calls = scriptedCalls({
  answer: (call) => {
    const scripted = onCall?.(call);
    if (scripted === 'no-answer') {
      return { kind: 'no-answer', reason: 'the connection closed' };
    }
    if (scripted !== undefined) {
      return { ...scripted, kind: 'answer' };
    }
    if (call.name === 'withdraw') {
      const { run } = call.body as { run: RunIdentity };
      const entry = { digest: 'e'.repeat(64), log: agents.get(call.node)!.log, sequence: 900 };
      return { body: { entry, outcome: 'withdrawn', run }, kind: 'answer', status: 200 };
    }
    const push = runPushSchema.parse(call.body);
    pushes.push({ node: call.node, push });
    return accept(call.node, push);
  },
  open: (node) => !offline.has(node),
  version,
});

/** A Hub serving `checkout`, as `serve` starts it. */
function serve(checkout: string | undefined) {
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
    pusher: runPusher({ calls, database, now, sleep: async () => {}, version }),
    version,
    warn: (message) => warnings.push(message),
  });
  return runner;
}

const request = (
  over: {
    from?: string;
    onFailure?: FailureChoice;
    version?: string;
    procedure?: string;
  } = {},
) => ({
  from: over.from,
  inputs: new Map([['version', over.version ?? '2.4.0']]),
  onFailure: over.onFailure,
  procedure: over.procedure ?? 'update',
});

async function start(checkout: string, over: Parameters<typeof request>[0] = {}) {
  const { digest } = await composeProcedure({ checkout, database }, request(over));
  return runner.start({ ...request(over), digest });
}

const started = (answer: StartAnswer): ProcedureRunIdentity => {
  if (answer.outcome !== 'started') {
    throw new Error(JSON.stringify(answer));
  }
  return answer.run;
};

const record = (run: ProcedureRunIdentity) => procedureStore(database).get(run)!;
const states = (run: ProcedureRunIdentity) => record(run).stages.map(({ state }) => state);
const reached = async (count: number) => poll(() => pushes.length).toBe(count);
const ended = async (run: ProcedureRunIdentity) => {
  await poll(() => record(run).state).not.toBe('running');
  return record(run);
};
/** Lets the runner look again a few times, to show that it does nothing. */
const settled = async () => {
  const before = looks;
  await poll(() => looks).toBeGreaterThan(before + 6);
};

type Status = 'completed' | 'failed' | 'interrupted' | 'working';

const entry = (payload: JsonValue) => ({ kind: 'operation' as const, payload });

/** Reports for the Agent of `node` how its last run went: a status for each step in order. */
function finish(
  node: NodeIdentity,
  statuses: readonly Status[] = [],
  { end = true }: { readonly end?: boolean } = {},
) {
  const { push } = pushes.findLast((each) => each.node === node)!;
  const { run } = push;
  const extra = push.operations.flatMap(({ id: operation }, index) => {
    const status = statuses[index] ?? (statuses.length === 0 ? 'completed' : 'skipped');
    const working = entry({ operation, run, status: 'working' });
    switch (status) {
      case 'working': {
        return [working];
      }
      case 'interrupted': {
        // The Hub holds the start already, so the step may have run.
        agents.get(node)!.report({ extra: [working] });
        return [entry({ detail: 'stopped', interrupted: true, operation, run, status: 'failed' })];
      }
      case 'skipped': {
        return end ? [entry({ detail: 'not tried', operation, run, status })] : [];
      }
      default: {
        const payload = { applyStarted: true, detail: `${status} it`, operation, run, status };
        return [working, entry(payload)];
      }
    }
  });
  agents.get(node)!.report({
    extra: [...extra, ...(end ? [{ kind: 'run' as const, payload: { event: 'ended', run } }] : [])],
  });
}

const goAway = (node: NodeIdentity) => {
  offline.add(node);
  agents.get(node)!.disconnect();
};
const comeBack = (node: NodeIdentity) => {
  offline.delete(node);
  agents.get(node)!.connect();
};

/** `clients` selects node-b and node-c. */
const threeNodes = () => {
  addNode(nodeA);
  addNode(nodeB);
  addNode(nodeC);
  return procedureCheckout({
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [client]\n',
  });
};

test('each stage is sent to all of its Nodes at once, and only after the stage before it succeeded', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  expect(pushes[0]).toMatchObject({
    node: nodeA,
    push: {
      operations: [
        {
          formula: 'procedures.step',
          id: 'procedures.step:update.server.install',
          inputs: { inputs: { VERSION: '2.4.0' } },
          requires: [],
        },
        {
          id: 'procedures.step:update.server.migrate',
          requires: ['procedures.step:update.server.install'],
        },
      ],
    },
  });
  finish(nodeA, ['completed'], { end: false });
  await settled();
  expect(pushes).toHaveLength(1);
  expect(states(run)).toEqual(['running', 'pending']);
  finish(nodeA);
  await reached(3);
  expect(pushes.slice(1).map(({ node }) => node)).toEqual([nodeB, nodeC]);
  finish(nodeB);
  await settled();
  expect(record(run).state).toBe('running');
  finish(nodeC);
  expect(await ended(run)).toMatchObject({
    reason: undefined,
    stages: [{ state: 'completed' }, { state: 'completed' }],
    state: 'completed',
  });
  expect(pushes).toHaveLength(3);
});

test('a stage’s work is a run in the Node’s activity audit log that names the procedure and the stage, and no value', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout, { version: 'plain-words-9317' }));
  await reached(1);
  finish(nodeA);
  const activity = readActivity(database, nodeA);
  expect(activity.map(({ event, subject }) => [event, subject])).toEqual([
    ['planned', 'procedures.step:update.server.install'],
    ['planned', 'procedures.step:update.server.migrate'],
    ['working', 'procedures.step:update.server.install'],
    ['completed', 'procedures.step:update.server.install'],
    ['working', 'procedures.step:update.server.migrate'],
    ['completed', 'procedures.step:update.server.migrate'],
  ]);
  expect(new Set(activity.map((each) => each.run))).toEqual(new Set([pushes[0]!.push.run]));
  expect(JSON.stringify(activity)).not.toContain('plain-words-9317');
  // A procedure is no part of the Node's configuration.
  expect(behindStore(database).get(nodeA)).toBeUndefined();
  expect(record(run).inputs).toEqual({ version: 'plain-words-9317' });
});

test('a digest other than the plan’s is refused, and nothing starts', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const { digest } = await composeProcedure({ checkout, database }, request());
  expect(await runner.start({ ...request({ version: '2.5.0' }), digest })).toEqual({
    outcome: 'plan-changed',
  });
  expect(await runner.start({ ...request({ from: 'clients' }), digest })).toEqual({
    outcome: 'plan-changed',
  });
  expect(procedureStore(database).list()).toEqual([]);
});

test('a start whose trust count the Hub could not finish raising is recorded, so it goes on', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  failAfterRaisePoint(database, 'between the record and its file write');
  const run = started(await start(checkout));
  await reached(1);
  expect(record(run).state).toBe('running');
  expect(warnings).toEqual([expect.stringContaining('could not finish raising its trust count')]);
  expect(readTrustFile(trustFilePath(database.filename))).toMatchObject({
    count: readState(database)?.count,
  });
});

test('a procedure the plan would refuse is refused with the same reason', async () => {
  serve(procedureCheckout());
  expect(await runner.start({ ...request({ from: 'nowhere' }), digest: 'd'.repeat(64) })).toEqual({
    detail: expect.stringContaining('no stage nowhere'),
    outcome: 'invalid',
  });
  serve(undefined);
  expect(await runner.start({ ...request(), digest: 'd'.repeat(64) })).toEqual({
    outcome: 'no-fleet',
  });
});

test('one Node that fails a check of the start keeps the whole run from starting', async () => {
  addNode(nodeA);
  const checkout = procedureCheckout();
  serve(checkout);
  expect(await start(checkout)).toEqual({
    outcome: 'refused',
    problems: [expect.stringContaining('node-b is not Ready')],
  });
  agents.set(nodeB, readyNode(database, nodeB, { formulas: [], now, version }));
  expect(await start(checkout)).toMatchObject({
    problems: [expect.stringContaining('handspike-hub node update node-b')],
  });
  agents.get(nodeB)!.report({ formulas: procedureFormulas, version: '0.3.0' });
  expect(await start(checkout)).toMatchObject({
    problems: [expect.stringMatching(/version 0\.3\.0.*node update node-b/u)],
  });
  expect(pushes).toEqual([]);
  // The stages before the one the run starts from are left alone.
  agents.get(nodeB)!.report({ formulas: procedureFormulas });
  goAway(nodeA);
  expect((await start(checkout, { from: 'clients' })).outcome).toBe('started');
});

const only = (node: string) =>
  `inputs: [version]\nstages: [{name: only, on: {node: ${node}}, steps: [{name: go, apply: go}]}]`;

test('two procedures run at the same time only when they share no Node', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout({
    'fleet/procedures/on-a.yaml': only('node-a'),
    'fleet/procedures/on-b.yaml': only('node-b'),
  });
  serve(checkout);
  const first = started(await start(checkout, { procedure: 'on-a' }));
  expect(await start(checkout)).toEqual({
    outcome: 'refused',
    problems: [expect.stringMatching(/node-a is in a run of on-a/u)],
  });
  const second = started(await start(checkout, { procedure: 'on-b' }));
  await reached(2);
  finish(nodeA);
  finish(nodeB);
  expect((await ended(first)).state).toBe('completed');
  expect((await ended(second)).state).toBe('completed');
});

test('a failed step stops the procedure once the other Nodes of the stage have finished', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  finish(nodeA);
  await reached(3);
  finish(nodeB, ['failed']);
  await settled();
  expect(record(run).state).toBe('running');
  finish(nodeC);
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/clients.*action install failed on node-b: failed it/u),
    stages: [{ state: 'completed' }, { state: 'stopped' }],
    state: 'stopped',
  });
});

test('a reason ends in one full stop, whatever the Agent said', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  const { push } = pushes[0]!;
  const [first] = push.operations;
  agents.get(nodeA)!.report({
    extra: [
      entry({
        detail: 'exited 1. Check it.',
        operation: first!.id,
        run: push.run,
        status: 'failed',
      }),
      { kind: 'run', payload: { event: 'ended', run: push.run } },
    ],
  });
  expect((await ended(run)).reason).toBe(
    'Stage server did not succeed: step install failed on node-a: exited 1. Check it.',
  );
});

test('a stopped procedure starts no later stage', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  finish(nodeA, ['failed']);
  expect((await ended(run)).stages.map(({ state }) => state)).toEqual(['stopped', 'pending']);
  expect(pushes).toHaveLength(1);
});

test('an Agent that restarted during an action leaves its outcome unknown, and nothing runs it again', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  finish(nodeA, ['completed', 'interrupted']);
  expect((await ended(run)).reason).toMatch(
    /outcome of action migrate on node-a is unknown: stopped\. Nothing runs it again\. Check node-a/u,
  );
  expect(pushes).toHaveLength(1);
});

test('an Agent that restarted during a checked step says that its check tells on the next run', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  finish(nodeA, ['interrupted']);
  expect((await ended(run)).reason).toMatch(
    /outcome of step install on node-a is unknown: stopped\. Check node-a.*its check/u,
  );
});

test('a stage does not start over an outcome that another run left unknown since the approval', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  // An ordinary run of a Node of the next stage, which its Agent cannot tell the end of.
  const other = newRunIdentity();
  const operation = 'scripts.step:tool';
  const { log, report } = agents.get(nodeB)!;
  runStore(database).recordPending(
    nodeB,
    other,
    log,
    [
      {
        attended: false,
        barrier: false,
        formula: 'scripts.step',
        formulaVersion: 2,
        id: operation,
        inputs: {},
        requires: [],
      },
    ],
    now(),
  );
  report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run: other } },
      entry({ operation, run: other, status: 'working' }),
    ],
  });
  report({
    extra: [
      entry({
        detail: 'it may still run',
        interrupted: true,
        operation,
        run: other,
        status: 'failed',
      }),
      { kind: 'run', payload: { event: 'ended', run: other } },
    ],
  });
  finish(nodeA);
  expect((await ended(run)).reason).toBe(
    `Stage clients did not start. node-b has an unknown outcome, of ${operation} in run ${other}. Check node-b before you start again.`,
  );
  expect(pushes).toHaveLength(1);
  // The operator who starts it again knows.
  started(await start(checkout, { from: 'clients' }));
  await reached(2);
});

test('a folder that no longer matches the approval stops the procedure before the stage, and says what changed', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  writeFileSync(
    join(checkout, 'fleet/procedures/update.yaml'),
    updateProcedure.replace('apply: install', 'apply: other'),
  );
  finish(nodeA);
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/step install of stage clients changed on node-b/u),
    stages: [{ state: 'completed' }, { state: 'stopped' }],
  });
  expect(pushes).toHaveLength(1);
});

test.each([
  [
    'a Node that joined',
    'fleet/hosts/node-c.yaml',
    'name: node-c\nos: debian\ntags: [client]\n',
    /clients.*now selects node-c/u,
  ],
  [
    'a Node that left',
    'fleet/hosts/node-b.yaml',
    'name: node-b\nos: debian\ntags: [client2]\n',
    /selects no Node/u,
  ],
  [
    'a step that was added',
    'fleet/procedures/update.yaml',
    updateProcedure.replace(
      '      - {name: migrate',
      '      - {name: more, apply: x}\n      - {name: migrate',
    ),
    /steps of stage server changed/u,
  ],
  ['a file that no longer reads', 'fleet/procedures/update.yaml', 'stages: 1', /is invalid/u],
])('%s stops the procedure before the next stage', async (_what, file, text, message) => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  writeFileSync(join(checkout, file), text);
  finish(nodeA);
  expect((await ended(run)).reason).toMatch(message);
  expect(pushes).toHaveLength(1);
});

test('a file that no longer reads is recorded by its name and problem, without its text', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const variables = 'layers/base/variables.yaml';
  const checkout = procedureCheckout({
    [variables]: 'port: 8080\ndb-password: "plain-words-9317"\n',
  });
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  writeFileSync(join(checkout, variables), 'port: 8080\ndb-password: "plain-words-9317\n');
  finish(nodeA);
  const { reason } = await ended(run);
  expect(reason).not.toContain('plain-words-9317');
  expect(reason).toMatch(
    /layers\/base\/variables\.yaml is invalid: Missing closing "quote at line 3, column 1\.$/u,
  );
});

test('another edit to the Fleet configuration does not affect a procedure', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  writeFileSync(join(checkout, 'layers/base/scripts.yaml'), 'broken: {nonsense: true}\n');
  finish(nodeA);
  await reached(2);
  finish(nodeB);
  expect((await ended(run)).state).toBe('completed');
});

test('a stage waits for a Node that is away or busy, and reaches none of its Nodes until all are free', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  goAway(nodeB);
  const other = newRunIdentity();
  const change = {
    attended: false,
    barrier: false,
    formula: 'x',
    formulaVersion: 1,
    id: 'x:y',
    inputs: {},
    requires: [],
  };
  runStore(database).recordPending(nodeC, other, agents.get(nodeC)!.log, [change], now());
  finish(nodeA);
  await poll(() => states(run)[1]).toBe('waiting');
  comeBack(nodeB);
  await settled();
  expect(pushes).toHaveLength(1);
  runStore(database).recordRefused(other, 'x', 'x', now());
  const lock = takePushLock(locks(), nodeC)!;
  await settled();
  expect(pushes).toHaveLength(1);
  lock.release();
  await reached(3);
  expect(record(run).stages[1]?.state).toBe('running');
});

test.each([
  ['paired again', () => void pairForTest(database, nodeC, now())],
  ['revoked', () => void nodeCredentials(database).revoke(nodeC, now())],
])('a Node that is %s stops the procedure before it sends anything more', async (word, end) => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  end();
  expect(await ended(run)).toMatchObject({
    reason: `node-c was ${word} while the procedure ran.`,
    stages: [{ state: 'stopped' }, { state: 'pending' }],
    state: 'stopped',
  });
  // Another Node goes on with what it was sent, and the stage after it never opens.
  finish(nodeA);
  await Bun.sleep(50);
  expect(states(run)).toEqual(['stopped', 'pending']);
  expect(pushes).toHaveLength(1);
});

const endings = [
  ['paired again', (hub: Database) => void pairForTest(hub, nodeC, now())],
  ['revoked', (hub: Database) => void nodeCredentials(hub).revoke(nodeC, now())],
] as const;

/** `base` on node-a, then two steps on node-b and node-c, of which the first has `down`, if any. */
const longFirstStep = (down = '') => `inputs: [version]
stages:
  - name: server
    on: {node: node-a}
    steps: [{name: base, apply: touch base, down: rm base}]
  - name: clients
    on: {tag: client}
    steps:
      - {name: backup, apply: slow backup${down}}
      - {name: install, apply: touch installed, down: rm installed}
`;

/** Runs `procedure` until node-b works on its first step of the second stage, with node-c waiting. */
async function untilNodeBWorks(procedure: string) {
  const checkout = threeNodes();
  writeFileSync(join(checkout, 'fleet/procedures/update.yaml'), procedure);
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  finish(nodeA);
  await reached(3);
  finish(nodeB, ['working'], { end: false });
  const { push } = pushes.find(({ node }) => node === nodeB)!;
  return { checkout, push, run };
}

test.each(endings)(
  'when a Node of the stage is %s, another starts no further step, before or after a rollback',
  async (_word, end) => {
    const { checkout, push, run } = await untilNodeBWorks(longFirstStep());
    end(database);
    expect((await ended(run)).state).toBe('stopped');
    expect(runsToEnd(database)(nodeB)).toEqual([push.run]);

    // The step at work has no down, so the rollback names it and does not wait for node-b.
    const plan = await planRollback({ checkout, database, version }, 'update');
    expect(plan.left).toEqual([expect.objectContaining({ node: nodeB, step: 'backup' })]);
    const rollback = started(
      await runner.startRollback({ digest: plan.digest, procedure: 'update' }),
    );
    await reached(4);
    finish(nodeA);
    const store = procedureStore(database);
    await poll(() => store.getRollback(rollback)?.state).toBe('completed');
    expect(runsToEnd(database)(nodeB)).toEqual([push.run]);
    finish(nodeB, ['completed']);
    expect(stepsInPlace(database, run).map(({ node, step }) => [node, step])).toEqual([
      [nodeB, 'backup'],
    ]);
  },
);

test.each(endings)(
  'when a Node of the stage is %s, a rollback waits for the report of a step at work that has a down',
  async (_word, end) => {
    const { checkout, run } = await untilNodeBWorks(longFirstStep(', down: rm backup'));
    end(database);
    await ended(run);
    const rollBack = async () => {
      const { digest } = await planRollback({ checkout, database, version }, 'update');
      return runner.startRollback({ digest, procedure: 'update' });
    };
    expect(await rollBack()).toEqual({
      outcome: 'refused',
      problems: [expect.stringMatching(/^node-b has not reported how run .* ended/u)],
    });
    finish(nodeB, ['completed']);
    expect(await rollBack()).toMatchObject({ outcome: 'started' });
  },
);

test.each(endings)(
  'a Node %s from another process while no Hub serves leaves the same record, and starts no rollback',
  async (_word, end) => {
    const { checkout, push, run } = await untilNodeBWorks(longFirstStep(', down: rm backup'));
    await runner.stop();
    const other = openExistingDatabase(join(folder, 'hub.db'));
    end(other);
    other.close();
    expect(record(run)).toMatchObject({
      onFailure: 'rollback',
      stages: [{ state: 'completed' }, { state: 'stopped' }],
      state: 'stopped',
    });
    expect(runsToEnd(database)(nodeB)).toEqual([push.run]);
    serve(checkout);
    runner.resume();
    finish(nodeB, ['completed']);
    await Bun.sleep(50);
    expect(procedureStore(database).latestRollback('update')).toBeUndefined();
    expect(pushes).toHaveLength(3);
  },
);

test('a Node paired again while its stage waits to open gets nothing of it', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  goAway(nodeC);
  finish(nodeA);
  await poll(() => states(run)[1]).toBe('waiting');
  pairForTest(database, nodeC, now());
  comeBack(nodeC);
  agents.get(nodeC)!.report();
  expect((await ended(run)).state).toBe('stopped');
  await Bun.sleep(50);
  expect(pushes).toHaveLength(1);
});

test('a stage whose Node stays away past the limit stops the procedure and reaches none of its Nodes', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  goAway(nodeB);
  finish(nodeA);
  await poll(() => states(run)[1]).toBe('waiting');
  await settled();
  waited += limitMs - 1;
  await settled();
  expect(record(run).state).toBe('running');
  waited += 1;
  expect(await ended(run)).toMatchObject({
    reason: expect.stringMatching(/clients.*waited 10 minutes.*node-b was not Ready/u),
    stages: [{ state: 'completed' }, { state: 'stopped' }],
  });
  expect(pushes).toHaveLength(1);
});

test('a Node with a network recovery hold stops the procedure without a wait', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  failedNetworkChange(database, nodeB, now());
  finish(nodeA);
  expect((await ended(run)).reason).toMatch(/node-b has a network recovery hold/u);
  expect(pushes).toHaveLength(1);
});

/** An apply of `node` whose network change is under way, and what ends it once its checks passed. */
function networkApply(node: NodeIdentity) {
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
  const agent = agents.get(node)!;
  runStore(database).recordPending(node, run, agent.log, [change], now());
  agent.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run } },
      entry({ operation, run, status: 'working' }),
      { kind: 'run', payload: { event: 'network', operation, phase: 'changing', run } },
    ],
  });
  return () => {
    advanceBarrier(database, networkHold(database, node)!, 'passed', 'Checks passed.', now());
    agent.report({
      extra: [
        entry({ detail: 'done', operation, run, status: 'completed' }),
        { kind: 'run', payload: { event: 'ended', run } },
      ],
    });
  };
}

test('a stage waits for a network apply that is still working on its Node', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  const end = networkApply(nodeB);
  finish(nodeA);
  await poll(() => states(run)[1]).not.toBe('pending');
  await settled();
  expect(record(run)).toMatchObject({ reason: undefined, state: 'running' });
  expect(pushes).toHaveLength(1);
  end();
  await reached(2);
  finish(nodeB);
  expect((await ended(run)).state).toBe('completed');
});

test('a start is not refused for a network apply that is still working, and its stage waits for it', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const end = networkApply(nodeA);
  const run = started(await start(checkout));
  await poll(() => states(run)[0]).toBe('waiting');
  await settled();
  expect(pushes).toEqual([]);
  end();
  await reached(1);
});

test('a network hold of an earlier run stops the procedure although the Node has a run in progress', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  failedNetworkChange(database, nodeB, now());
  runStore(database).recordPending(
    nodeB,
    newRunIdentity(),
    agents.get(nodeB)!.log,
    pushes[0]!.push.operations,
    now(),
  );
  finish(nodeA);
  expect((await ended(run)).reason).toMatch(/node-b has a network recovery hold/u);
});

/** Records that the repaired network of `node` passed its checks, and an approval is what is left. */
const verified = (node: NodeIdentity) =>
  advanceBarrier(database, networkHold(database, node)!, 'verified', 'Approve a plan.', now(), {
    connection: crypto.randomUUID(),
    id: crypto.randomUUID(),
  });

test('a start refused for a hold says what is left to do about it', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  failedNetworkChange(database, nodeA, now());
  const refusal = async () => {
    const answer = await start(checkout);
    return answer.outcome === 'refused' ? answer.problems : [];
  };
  expect(await refusal()).toContainEqual(
    expect.stringMatching(/recovery hold\. .*Repair or revert.*verify-network node-a.*[^.]\.$/u),
  );
  verified(nodeA);
  expect(await refusal()).toContain('node-a has a network recovery hold. Approve a plan.');
});

test('a stage stopped by a hold says what is left to do about it', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  failedNetworkChange(database, nodeB, now());
  verified(nodeB);
  finish(nodeA);
  expect((await ended(run)).reason).toBe(
    'Stage clients did not start. node-b has a network recovery hold. Approve a plan.',
  );
});

test('a step whose network check failed says what is left to do about its hold', async () => {
  addNode(nodeB);
  addNode(nodeC);
  const checkout = procedureCheckout({
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [client]\n',
    'fleet/procedures/update.yaml': updateProcedure.replace(
      '{name: install, inputs',
      '{name: install, changesNetwork: true, inputs',
    ),
  });
  serve(checkout);
  const run = started(await start(checkout, { from: 'clients' }));
  await reached(2);
  const { push } = pushes.find(({ node }) => node === nodeB)!;
  const step = { operation: push.operations[0]!.id, run: push.run };
  agents.get(nodeB)!.report({
    extra: [
      entry({ ...step, status: 'working' }),
      { kind: 'run', payload: { ...step, event: 'network', phase: 'changing' } },
      entry({ ...step, detail: 'failed it', status: 'failed' }),
      { kind: 'run', payload: { event: 'ended', run: push.run } },
    ],
  });
  verified(nodeB);
  finish(nodeC);
  expect((await ended(run)).reason).toBe(
    'Stage clients did not succeed: action install failed on node-b: failed it. node-b has a network recovery hold. Approve a plan.',
  );
});

test('a step that now needs the operator’s identity file stops the procedure without a wait', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout({
    'fleet/procedures/update.yaml': updateProcedure.replace(
      '{name: install, inputs',
      '{name: install, changesNetwork: true, inputs',
    ),
  });
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  const { ssh } = await accessFixture();
  recordAccessRoute(database, nodeB, ssh);
  finish(nodeA);
  expect((await ended(run)).reason).toMatch(/node-b.*administrator identity file/u);
  expect(pushes).toHaveLength(1);
});

test('a Node that returns in time goes on with its steps', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  goAway(nodeA);
  await settled();
  waited += limitMs - 1;
  await settled();
  comeBack(nodeA);
  await settled();
  // Another absence has a limit of its own.
  goAway(nodeA);
  await settled();
  waited += limitMs - 1;
  await settled();
  comeBack(nodeA);
  finish(nodeA);
  await reached(2);
  expect(runsToEnd(database)(nodeA)).toEqual([]);
  expect(states(run)[0]).toBe('completed');
});

test('a report from a Node without a connection shows that it is back', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  started(await start(checkout));
  await reached(1);
  goAway(nodeA);
  await settled();
  waited += limitMs - 1;
  finish(nodeA, ['working'], { end: false });
  waited += 1;
  await settled();
  expect(runsToEnd(database)(nodeA)).toEqual([]);
});

test('a Node away past the limit stops the procedure, is told to end its run, and shows what it did', async () => {
  const checkout = threeNodes();
  serve(checkout);
  const run = started(await start(checkout, { from: 'clients' }));
  await reached(2);
  goAway(nodeB);
  await settled();
  waited += limitMs;
  await poll(() => runsToEnd(database)(nodeB)).toHaveLength(1);
  // The other Node of the stage finishes first.
  expect(record(run).state).toBe('running');
  finish(nodeC);
  expect((await ended(run)).reason).toMatch(/node-b went away.*unknown/u);
  const { run: sent } = pushes.find(({ node }) => node === nodeB)!.push;
  // The Node is refused until it has reported what it did.
  comeBack(nodeB);
  expect(await start(checkout, { from: 'clients' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringContaining(`node-b has not reported how run ${sent}`)],
  });
  finish(nodeB);
  expect(runsToEnd(database)(nodeB)).toEqual([]);
  expect(runStore(database).get(sent)?.operations).toMatchObject([{ status: 'completed' }]);
  expect(record(run).state).toBe('stopped');
  expect((await start(checkout, { from: 'clients' })).outcome).toBe('started');
});

test('a push that never reached the Agent is sent again once, as a new run', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  let lost = true;
  onCall = ({ name }) => {
    if (name === 'run' && lost) {
      return 'no-answer';
    }
    lost = false;
    return undefined;
  };
  serve(checkout);
  const run = started(await start(checkout));
  // The withdrawal settles that the Agent never accepted the first push.
  await reached(1);
  await settled();
  expect(pushes).toHaveLength(1);
  expect(record(run).stages[0]?.nodes[0]?.run).toBe(pushes[0]!.push.run);
  expect(
    runStore(database)
      .list(nodeA)
      .map(({ outcome }) => outcome),
  ).toEqual(['withdrawn', 'accepted']);
});

test('a push the Hub cannot settle is not sent again, and counts as away after the limit', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  onCall = ({ node }) => {
    goAway(node);
    return 'no-answer';
  };
  serve(checkout);
  const run = started(await start(checkout));
  await poll(() => runStore(database).list(nodeA)).toHaveLength(1);
  await settled();
  waited += limitMs;
  expect((await ended(run)).reason).toMatch(/node-a went away.*unknown/u);
  expect(runStore(database).list(nodeA)).toHaveLength(1);
});

const tries = () => runStore(database).list(nodeB).length;

test('with a failure in the stage, a Node its push never reached is not sent the stage again', async () => {
  const checkout = threeNodes();
  onCall = ({ name, node }) =>
    name === 'run' && node === nodeB ? { body: { code: 'too_many_runs' }, status: 503 } : undefined;
  serve(checkout);
  const run = started(await start(checkout, { from: 'clients' }));
  // The Hub tries again at once, and then waits.
  await poll(tries).toBe(2);
  finish(nodeC, ['failed']);
  waited += 60_000;
  expect((await ended(run)).reason).toMatch(/failed on node-c.*never reached node-b/u);
  expect(tries()).toBe(2);
});

/** Starts `clients` with its push to node-c refused, and node-c away since. */
async function startWithoutNodeC() {
  const checkout = threeNodes();
  onCall = ({ name, node }) => {
    if (name !== 'run' || node !== nodeC) {
      return undefined;
    }
    goAway(nodeC);
    return { body: { code: 'too_many_runs' }, status: 503 };
  };
  serve(checkout);
  const run = started(await start(checkout, { from: 'clients' }));
  await reached(1);
  await poll(() => offline.has(nodeC)).toBe(true);
  onCall = undefined;
  return run;
}

test('a Node given up on keeps the stage from a Node that comes back at the same look', async () => {
  const run = await startWithoutNodeC();
  goAway(nodeB);
  await settled();
  // Nothing awaits between these, so one look sees both.
  waited += limitMs;
  comeBack(nodeC);
  expect((await ended(run)).reason).toMatch(/node-b went away.*never reached node-c/u);
  expect(pushes.map(({ node }) => node)).toEqual([nodeB]);
});

test('a failed step keeps the stage from a Node it never reached, before the failed Node’s run ends', async () => {
  const run = await startWithoutNodeC();
  finish(nodeB, ['failed'], { end: false });
  waited += 60_000;
  comeBack(nodeC);
  await settled();
  expect(pushes.map(({ node }) => node)).toEqual([nodeB]);
  // The Node that accepted the stage finishes before the procedure stops.
  expect(record(run).state).toBe('running');
  const { push } = pushes[0]!;
  agents.get(nodeB)!.report({
    extra: [{ kind: 'run', payload: { event: 'ended', run: push.run } }],
  });
  expect((await ended(run)).reason).toMatch(/failed on node-b.*never reached node-c/u);
  expect(pushes).toHaveLength(1);
});

// A Hub that stopped, then one that serves the same database again.
async function restart(checkout: string) {
  await runner.stop();
  serve(checkout);
  runner.resume();
}

test('a Hub that restarts before the first stage goes on with it', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  goAway(nodeA);
  comeBack(nodeA);
  const lock = takePushLock(locks(), nodeA)!;
  const run = started(await start(checkout));
  await poll(() => states(run)[0]).toBe('waiting');
  await restart(checkout);
  lock.release();
  await reached(1);
  finish(nodeA);
  await reached(2);
  finish(nodeB);
  expect((await ended(run)).state).toBe('completed');
});

test('a Hub that restarts during a stage settles it from the reports, sends nothing twice and goes on', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  await restart(checkout);
  await settled();
  expect(pushes).toHaveLength(1);
  finish(nodeA);
  await reached(2);
  expect(pushes[1]?.node).toBe(nodeB);
  finish(nodeB);
  expect((await ended(run)).state).toBe('completed');
});

test('a run started before the Hub took up the ones left going is driven once', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  started(await start(checkout));
  runner.resume();
  await reached(1);
  await settled();
  expect(pushes).toHaveLength(1);
  expect(warnings).toEqual([]);
});

test('a stage that ended while no Hub served is settled when one serves again', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  await runner.stop();
  finish(nodeA, ['completed', 'failed']);
  serve(checkout);
  runner.resume();
  expect((await ended(run)).reason).toMatch(/action migrate failed on node-a/u);
  expect(pushes).toHaveLength(1);
});

test('a Hub that died between the pushes of one stage sends it only to the Nodes it did not send it to', async () => {
  const checkout = threeNodes();
  serve(checkout);
  // The Hub dies as it is about to record the push to node-c.
  onCall = ({ node }) =>
    node === nodeC ? { body: { code: 'log_changed' }, status: 409 } : undefined;
  const run = started(await start(checkout, { from: 'clients' }));
  await reached(1);
  await runner.stop();
  onCall = undefined;
  serve(checkout);
  runner.resume();
  await reached(2);
  await settled();
  expect(pushes.map(({ node }) => node)).toEqual([nodeB, nodeC]);
  finish(nodeB);
  finish(nodeC);
  expect((await ended(run)).state).toBe('completed');
});

test('a push the Hub died in is withdrawn before anything more is sent', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  await runner.stop();
  // As the Hub left it when it died before the answer came.
  database.run(
    "UPDATE run SET outcome = 'pending', accepted_log = NULL, accepted_sequence = NULL, accepted_digest = NULL, settled_at = NULL",
  );
  serve(checkout);
  expect(runStore(database).get(pushes[0]!.push.run)?.outcome).toBe('unanswered');
  runner.resume();
  await reached(2);
  const names = calls.sent.filter(({ node }) => node === nodeA).map(({ name }) => name);
  expect(names.slice(-2)).toEqual(['withdraw', 'run']);
  expect(record(run).stages[0]?.nodes[0]?.run).toBe(pushes[1]!.push.run);
});

test('each wait starts again when the Hub serves', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  goAway(nodeA);
  await settled();
  waited += limitMs - 1;
  await restart(checkout);
  await settled();
  waited += limitMs - 1;
  await settled();
  expect(record(run).state).toBe('running');
  waited += 1;
  expect((await ended(run)).reason).toMatch(/node-a went away/u);
});

test('a folder that changed while the Hub was down stops the procedure at the next stage', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  await runner.stop();
  finish(nodeA);
  writeFileSync(join(checkout, 'layers/base/variables.yaml'), 'port: 9999\n');
  serve(checkout);
  runner.resume();
  expect((await ended(run)).reason).toMatch(/step install of stage clients changed on node-b/u);
});

test('a Hub that serves without a checkout stops a procedure it cannot compare, and says so', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  await runner.stop();
  finish(nodeA);
  serve(undefined);
  runner.resume();
  expect((await ended(run)).reason).toMatch(/without a Fleet configuration/u);
});

test('a reset store no longer has the input values, so the procedure stops', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const run = started(await start(checkout));
  await reached(1);
  database.run('DELETE FROM store_entry WHERE name GLOB ?', ['procedure-inputs/*']);
  finish(nodeA);
  expect((await ended(run)).reason).toMatch(/input values/u);
});

test('a Hub that is stopping starts no procedure', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  await runner.stop();
  expect(await start(checkout)).toEqual({ outcome: 'stopping' });
});

test('an apply is refused while the Node works on a stage, and the stage’s end lets it through', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  started(await start(checkout));
  await reached(1);
  expect(runStore(database).inProgress(nodeA)).toEqual({
    carriedBy: 'agent',
    run: pushes[0]!.push.run,
  });
  finish(nodeA);
  expect(runStore(database).inProgress(nodeA)).toBeUndefined();
});

const procedureFile = 'fleet/procedures/update.yaml';
const withDown = updateProcedure.replace(
  'apply: touch installed',
  'apply: touch installed\n        down: rm installed',
);

test('a run records its failure choice and what earlier runs left in place, and goes on although its own work is in place too', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout({ [procedureFile]: withDown });
  const first = stoppedRun(database, nodeA, agents.get(nodeA)!, {
    applied: ['install'],
    stage: 'server',
  });
  serve(checkout);
  const run = started(await start(checkout));
  expect(record(run)).toMatchObject({
    attempt: first,
    earlier: [{ down: expect.any(String), node: nodeA, stage: 'server', step: 'install' }],
    onFailure: 'rollback',
    onFailureGiven: false,
  });
  await reached(1);
  finish(nodeA);
  await reached(2);
  finish(nodeB);
  expect((await ended(run)).state).toBe('completed');
  expect(procedureStore(database).sealedInputs(run)).toBeDefined();
});

test('an edit to the down of a step in place in a skipped stage stops the run before its next stage', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout({ [procedureFile]: withDown });
  stoppedRun(database, nodeA, agents.get(nodeA)!, { applied: ['install'], stage: 'server' });
  serve(checkout);
  const { digest } = await composeProcedure({ checkout, database }, request({ from: 'clients' }));
  writeFileSync(join(checkout, procedureFile), withDown.replace('rm installed', 'rm other'));
  expect(await runner.start({ ...request({ from: 'clients' }), digest })).toEqual({
    outcome: 'plan-changed',
  });
  const three = `${withDown}  - {name: last, on: {node: node-b}, steps: [{name: end, apply: x}]}\n`;
  writeFileSync(join(checkout, procedureFile), three);
  const run = started(await start(checkout, { from: 'clients' }));
  await reached(1);
  writeFileSync(join(checkout, procedureFile), three.replace('rm installed', 'rm other'));
  finish(nodeB);
  expect((await ended(run)).reason).toMatch(
    /changed since the approval: the down of step install of stage server.*in place on node-a, changed/u,
  );
  expect(pushes).toHaveLength(1);
});

test('an edit to what a failed step does stops the run, unless the operator chose it for the run', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout();
  serve(checkout);
  const edited = async (over: Parameters<typeof request>[0]) => {
    writeFileSync(join(checkout, procedureFile), updateProcedure);
    const before = pushes.length;
    const run = started(await start(checkout, over));
    await reached(before + 1);
    writeFileSync(join(checkout, procedureFile), `onFailure: rollback\n${updateProcedure}`);
    finish(nodeA);
    return run;
  };
  const chosen = await edited({ onFailure: 'stop' });
  await reached(2);
  finish(nodeB);
  expect((await ended(chosen)).state).toBe('completed');
  const run = await edited({});
  expect((await ended(run)).reason).toMatch(/a failed step now means rollback, and meant stop/u);
});

test('a run that would roll back is refused while a Node with work in place cannot be reached', async () => {
  addNode(nodeA);
  addNode(nodeB);
  const checkout = procedureCheckout({ [procedureFile]: withDown });
  stoppedRun(database, nodeA, agents.get(nodeA)!, { applied: ['install'], stage: 'server' });
  serve(checkout);
  goAway(nodeA);
  expect(await start(checkout, { from: 'clients' })).toEqual({
    outcome: 'refused',
    problems: [expect.stringMatching(/^node-a is not Ready/u)],
  });
  expect(await start(checkout, { from: 'clients', onFailure: 'stop' })).toMatchObject({
    outcome: 'started',
  });
});
