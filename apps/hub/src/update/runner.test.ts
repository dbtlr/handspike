import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Exchange } from '@handspike/api/connection.js';
import {
  attemptIdentitySchema,
  instanceIdentitySchema,
  logIdentitySchema,
  newAttemptIdentity,
  newInstanceIdentity,
  newRunIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { AttemptIdentity, InstanceIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import type { Report } from '@handspike/api/report.js';
import { updateManifestSchema } from '@handspike/api/update.js';
import type { UpdateManifest } from '@handspike/api/update.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { pushLockFolder, takePushLock } from '../apply/push-lock.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { nodeStates } from '../database/node-list.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { runStore } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { updateStore } from '../database/updates.js';
import { failedNetworkChange } from '../network/fixture.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import type { ScriptedCalls } from '../runs/scripted-calls.js';
import { hubBuilds } from './builds.js';
import { describeUpdate } from './describe.js';
import { updateRunner } from './runner.js';
import type { Reinstall, UpdateRunnerSettings } from './runner.js';
import { updateScheduler } from './schedule.js';

// The Hub's update steps against a stand-in Agent on a scripted
// Agent connection, on a hand-driven clock: every wait moves the clock and lets the stand-in act.

const hubVersion = '0.5.2';
const oldVersion = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const log = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
const at = (ms: number): string => new Date(Date.UTC(2026, 11, 9, 12) + ms).toISOString();
const minutes = (count: number): number => count * 60 * 1000;

type Versions = { agent: string; cli?: string };

let database: Database;
let databasePath = '';
let buildsFolder = '';
let clock = 0;
// Run at each wait, after the clock moves: what the stand-in Agent does meanwhile.
let duringWait: (() => void) | undefined;

// What the Node's Agent connection is: open for calls or not, the version it names, and whether
// the Agent closed it at the hello.
let open = true;
let connectionVersion: string | undefined;
let helloRefused = false;

type Call = { name: string; manifest?: UpdateManifest; timeoutMs: number };
let calls: Call[] = [];
let replyTo: (call: Call) => Exchange;
let connections: ScriptedCalls;

// The Agent's report, naming `completed` attempts and `versions`, from `instance`.
function report(
  versions: Versions,
  completed: readonly AttemptIdentity[] = [],
  instance: InstanceIdentity = newInstanceIdentity(),
  networkHold?: Report['networkHold'],
): void {
  reportRecorder(database, () => at(clock))(
    nodeA,
    reportSchema.parse({
      completedAttempts: completed,
      entries: [],
      formulas: [],
      instance,
      intervalSeconds: 900,
      log: { createdAt: at(0), identity: log, origin: { kind: 'first-start' } },
      networkHold,
      versions: { ...versions, target: 'linux-x64' },
    }),
  );
}

const wait = async (ms: number): Promise<void> => {
  clock += ms;
  duringWait?.();
};

const agentInstance = instanceIdentitySchema.parse('1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e');

const answer = (status: number, body: unknown): Exchange => ({ body, kind: 'answer', status });
const noAnswer: Exchange = { kind: 'no-answer', reason: 'The Agent did not answer in time.' };

// A status call answered 200 for node-a at the Hub's version.
const statusOk = answer(200, {
  instance: agentInstance,
  node: nodeA,
  program: 'agent',
  version: hubVersion,
});

const accepted = (call: Call, staged: string[]): Exchange =>
  answer(202, {
    attempt: call.manifest?.attempt,
    instance: agentInstance,
    outcome: 'accepted',
    staged,
    version: call.manifest?.version,
  });

const refused = (reason: string): Exchange =>
  answer(422, {
    detail: `Refused: ${reason}.`,
    instance: agentInstance,
    outcome: 'refused',
    reason,
  });

const updateCalls = () => calls.filter((call) => call.name === 'update');
const statusCalls = () => calls.filter((call) => call.name === 'status');

function runner(extra: Partial<UpdateRunnerSettings> = {}) {
  return updateRunner({
    builds: hubBuilds(buildsFolder, hubVersion),
    calls: connections,
    clock: () => clock,
    database,
    now: () => at(clock),
    pollMs: 1000,
    pushLocks: pushLockFolder(databasePath),
    pushWaitMs: 5000,
    retryMs: 10_000,
    sleep: wait,
    updateLocks: join(databasePath, '..', 'update'),
    version: hubVersion,
    ...extra,
  });
}

const attemptsOf = () => updateStore(database).attempts(nodeA);

// Gives node-a an SSH route, so step 2 runs for it.
const route = (): void => {
  sshRoutes(database).record(
    nodeA,
    { account: 'handspike', address: '192.0.2.10', port: 22 },
    at(0),
  );
};

// A reinstall whose connection never reaches the machine.
const unreachedMachine: Reinstall = async () => ({
  detail: 'ssh: connect timed out',
  kind: 'unreached',
});

// A reinstall that places both binaries at once.
const placed: Reinstall = async () => ({ kind: 'placed' });

beforeEach(() => {
  const folder = makeScratchDirectory('hub-update-runner-');
  databasePath = join(folder, 'hub.db');
  database = openDatabase(databasePath);
  pairForTest(database, nodeA, at(0));
  updateStore(database).recordTarget(nodeA, 'linux-x64', 'report', at(0));
  buildsFolder = join(folder, 'builds');
  mkdirSync(join(buildsFolder, hubVersion), { recursive: true });
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-agent-linux-x64'), 'agent build');
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-linux-x64'), 'cli build');
  clock = 0;
  calls = [];
  duringWait = undefined;
  open = true;
  connectionVersion = undefined;
  helloRefused = false;
  replyTo = () => answer(404, { code: 'not_found' });
  connections = scriptedCalls({
    agentVersion: () => (open ? (connectionVersion ?? hubVersion) : undefined),
    answer: (sent) => {
      const call: Call = {
        name: sent.name,
        timeoutMs: sent.timeoutMs,
        ...(sent.name === 'update' ? { manifest: updateManifestSchema.parse(sent.body) } : {}),
      };
      calls.push(call);
      return replyTo(call);
    },
    open: () => open,
    refusedHello: () => helloRefused,
    version: hubVersion,
    wait,
  });
});

test('a Node to pair again gets no step and no reinstall, and is not held for an operator', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  hubCredentials(database).remove(nodeA);
  const reinstalled: string[] = [];
  const reinstall: Reinstall = async (node) => {
    reinstalled.push(node);
    return { kind: 'placed' };
  };
  const run = runner({ reinstall });
  expect(await run.bring(nodeA, 'schedule')).toEqual({
    kind: 'skipped',
    reason: 'to-pair-again',
  });
  expect(await run.bring(nodeA, 'operator')).toEqual({
    kind: 'skipped',
    reason: 'to-pair-again',
  });
  expect(calls).toEqual([]);
  expect(reinstalled).toEqual([]);
  expect(updateStore(database).get(nodeA)).toBeUndefined();
});

test('a Node whose Hub credential goes while step 1 runs gets no step 2, and is not held', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  const reinstalled: string[] = [];
  const reinstall: Reinstall = async (node) => {
    reinstalled.push(node);
    return { kind: 'placed' };
  };
  // The refusal fails step 1 at once, before any wait: the credential goes as the step ends.
  replyTo = () => {
    hubCredentials(database).remove(nodeA);
    return refused('wrong_platform');
  };
  expect(await runner({ reinstall }).bring(nodeA, 'schedule')).toEqual({
    kind: 'skipped',
    reason: 'to-pair-again',
  });
  expect(reinstalled).toEqual([]);
  expect(updateStore(database).get(nodeA)?.state).not.toBe('operator');
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'failed']]);
});

test('step 1 succeeds on a report from the new instance naming its attempt, after a 200 from status', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  let attempt: AttemptIdentity | undefined;
  replyTo = (call) => {
    if (call.name === 'status') {
      return statusOk;
    }
    attempt = call.manifest?.attempt;
    return accepted(call, ['agent', 'cli']);
  };
  let waits = 0;
  duringWait = () => {
    waits += 1;
    if (waits === 2) {
      // A late report from the instance that took the call, naming the attempt, does not count.
      report(
        { agent: hubVersion, cli: hubVersion },
        [attempt ?? attemptIdentitySchema.parse(crypto.randomUUID())],
        agentInstance,
      );
    }
    if (waits === 4 && attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  const [update] = updateCalls();
  // The call is the manifest alone, and waits the rest of the step's bound.
  expect(update?.manifest).toMatchObject({ target: 'linux-x64', version: hubVersion });
  expect(Object.keys(update?.manifest?.binaries ?? {})).toEqual(['agent', 'cli']);
  expect(update?.timeoutMs).toBe(minutes(15));
  expect(statusCalls()).toHaveLength(1);
  expect(updateStore(database).get(nodeA)).toMatchObject({ state: 'current', version: hubVersion });
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'succeeded']]);
});

test('a binary already at the version is left out, and not_at_version gets one more call with both', async () => {
  report({ agent: hubVersion, cli: oldVersion });
  replyTo = (call) => {
    if (call.name === 'status') {
      return statusOk;
    }
    if (call.manifest?.binaries.agent === undefined) {
      return refused('not_at_version');
    }
    return accepted(call, ['cli']);
  };
  duringWait = () => {
    const attempt = updateCalls()[0]?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(updateCalls().map((call) => Object.keys(call.manifest?.binaries ?? {}))).toEqual([
    ['cli'],
    ['agent', 'cli'],
  ]);
  const attempts = updateCalls().map((call) => call.manifest?.attempt);
  expect(new Set(attempts).size).toBe(1);
});

test.each([
  ['the Agent refused the Hub’s credential at the hello', 'hello'],
  ['the Agent refused the Hub’s version', '426'],
])('step 1 fails at once when %s, and step 2 runs', async (_why, refusal) => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  if (refusal === 'hello') {
    open = false;
    helloRefused = true;
  } else {
    replyTo = () =>
      answer(426, {
        accepted: { from: '0.4.0', to: '0.4.0' },
        code: 'version_unsupported',
        receiver: 'agent/0.4.0',
        remedy: 'Bring the Agent to the version.',
        sender: 'hub/0.5.2',
      });
  }
  let reinstalled: AttemptIdentity | undefined;
  const reinstall: Reinstall = async (_node, attempt) => {
    reinstalled = attempt;
    return { kind: 'placed' };
  };
  duringWait = () => {
    if (reinstalled !== undefined) {
      open = true;
      helloRefused = false;
      replyTo = () => statusOk;
      report({ agent: hubVersion, cli: hubVersion }, [reinstalled]);
    }
  };
  expect(await runner({ reinstall }).bring(nodeA, 'schedule')).toEqual({
    kind: 'current',
    step: 2,
  });
  expect(updateCalls()).toHaveLength(refusal === 'hello' ? 0 : 1);
  const [first, second] = attemptsOf();
  expect(first?.ended?.outcome).toBe('failed');
  expect(first?.ended?.at).toBe(first?.startedAt);
  expect(second?.ended?.outcome).toBe('succeeded');
});

test('update_under_way, download_failed and no answer are called again within the bound; the bound fails the step', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  const replies: Exchange[] = [
    refused('update_under_way'),
    refused('download_failed'),
    noAnswer,
    answer(500, { error: 'boom' }),
  ];
  replyTo = () => replies.shift() ?? noAnswer;
  const outcome = await runner({ updateCallBoundMs: minutes(1) }).bring(nodeA, 'report');
  // Called at 0, 10, 20, 30, 40, and 50 seconds, then the minute passed with the connection open.
  expect(updateCalls()).toHaveLength(6);
  expect(attemptsOf()[0]?.ended).toMatchObject({ outcome: 'failed' });
  expect(attemptsOf()[0]?.ended?.detail).toMatch(/no answer within 60 seconds/u);
  // The Hub holds no SSH route, so step 2 did not run: the Node is held for an operator, with a
  // reason that names step 1's failure and the missing route.
  expect(attemptsOf()).toHaveLength(1);
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(updateStore(database).get(nodeA)?.state).toBe('operator');
  expect(await runner().bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'held' });
});

test('download_failed answered once is called again within the bound, and the next call is accepted', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  let downloads = 0;
  replyTo = (call) => {
    if (call.name === 'status') {
      return statusOk;
    }
    downloads += 1;
    return downloads === 1 ? refused('download_failed') : accepted(call, ['agent', 'cli']);
  };
  duringWait = () => {
    const attempt = updateCalls()[1]?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(updateCalls()).toHaveLength(2);
  expect(new Set(updateCalls().map((call) => call.manifest?.attempt)).size).toBe(1);
});

test('a refusal that ends the step with no SSH route holds the Node for an operator, naming both', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = () => refused('wrong_platform');
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  const outcome = await runner().bring(nodeA, 'schedule');
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(outcome.kind === 'operator' && outcome.failures.join(' ')).toMatch(
    /wrong_platform.*no SSH route/su,
  );
  expect(updateStore(database).get(nodeA)?.state).toBe('operator');
  const detail = behindStore(database).get(nodeA)?.detail ?? '';
  expect(detail).toContain('wrong_platform');
  expect(detail).toContain('holds no SSH route');
  expect(detail).not.toContain('Both steps');
});

test('a refusal fails step 1 at once; a report naming another attempt or another version never succeeds', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  replyTo = (call) => (call.name === 'status' ? statusOk : refused('wrong_platform'));
  duringWait = () => {
    report({ agent: hubVersion, cli: oldVersion }, [
      attemptsOf().at(-1)?.attempt ?? attemptIdentitySchema.parse(crypto.randomUUID()),
    ]);
  };
  const outcome = await runner({ reinstall: placed, reinstallBoundMs: minutes(1) }).bring(
    nodeA,
    'report',
  );
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(attemptsOf()[0]?.ended?.detail).toMatch(/wrong_platform/u);
  expect(statusCalls()).toHaveLength(0);
  expect(updateStore(database).get(nodeA)).toMatchObject({ state: 'operator' });
});

test('a step succeeds only once the status call answers 200', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  let status: Exchange = noAnswer;
  replyTo = (call) => (call.name === 'status' ? status : accepted(call, ['agent', 'cli']));
  duringWait = () => {
    const attempt = updateCalls().at(-1)?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  const failing = await runner({
    reinstallBoundMs: minutes(1),
    updateCallBoundMs: minutes(1),
  }).bring(nodeA, 'report');
  expect(failing).toMatchObject({ kind: 'operator' });
  expect(statusCalls().length).toBeGreaterThan(1);

  status = statusOk;
  expect(await runner().bring(nodeA, 'operator')).toEqual({ kind: 'current', step: 1 });
});

test('step 3 holds until the operator asks or the Hub version changes', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = () => refused('wrong_platform');
  expect(await runner().bring(nodeA, 'report')).toMatchObject({ kind: 'operator' });
  calls = [];
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'skipped', reason: 'held' });
  expect(await runner().bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'held' });
  expect(calls).toEqual([]);

  // Another Hub version starts over at step 1.
  mkdirSync(join(buildsFolder, '0.5.3'));
  writeFileSync(join(buildsFolder, '0.5.3', 'handspike-agent-linux-x64'), 'agent');
  writeFileSync(join(buildsFolder, '0.5.3', 'handspike-linux-x64'), 'cli');
  const newer = await runner({
    builds: hubBuilds(buildsFolder, '0.5.3'),
    version: '0.5.3',
  }).bring(nodeA, 'schedule');
  expect(newer).toMatchObject({ kind: 'operator' });
  expect(calls.filter((call) => call.manifest?.version === '0.5.3')).toHaveLength(1);

  calls = [];
  expect(await runner().bring(nodeA, 'operator')).toMatchObject({ kind: 'operator' });
  expect(updateCalls()).toHaveLength(1);
});

test('a revoked Node, a Node at the version, and a Node whose steps are under way get no step', async () => {
  report({ agent: hubVersion, cli: hubVersion });
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'skipped', reason: 'at-version' });
  report({ agent: oldVersion, cli: hubVersion });
  const lock = takePushLock(pushLockFolder(databasePath), nodeA);
  expect(await runner().bring(nodeA, 'report')).toEqual({
    kind: 'skipped',
    reason: 'push-under-way',
  });
  lock?.release();
  nodeCredentials(database).revoke(nodeA, at(1));
  expect(await runner().bring(nodeA, 'operator')).toEqual({
    kind: 'skipped',
    reason: 'not-paired',
  });
  expect(calls).toEqual([]);
});

test('a Node whose last report names the Hub’s version and whose connection names another gets the steps', async () => {
  report({ agent: hubVersion, cli: hubVersion });
  connectionVersion = oldVersion;
  replyTo = (call) => {
    if (call.name === 'status') {
      return statusOk;
    }
    // The Agent restarts at the Hub's version, and its new connection names it.
    connectionVersion = undefined;
    return accepted(call, ['agent', 'cli']);
  };
  duringWait = () => {
    const attempt = updateCalls()[0]?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(updateCalls()).toHaveLength(1);
});

test('step 1 is not reached when the Hub knows no build target, and no call is made', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  database.run('DELETE FROM node_target');
  expect(await runner().bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(calls).toEqual([]);
  expect(attemptsOf()[0]?.ended).toMatchObject({
    detail: expect.stringContaining('build target'),
    outcome: 'unreached',
  });
});

test('with no connection open for calls within 60 seconds step 1 is not reached, and no SSH route leaves the Node offline', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  open = false;
  const run = runner();
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(clock).toBe(minutes(1));
  expect(calls).toEqual([]);
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'unreached']]);
  expect(updateStore(database).get(nodeA)?.state).toBe('offline');
  // An offline Node gets the steps again.
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

test('a connection that opens within 60 seconds of the step’s start gets the update call', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  open = false;
  duringWait = () => {
    if (clock >= 30_000) {
      open = true;
    }
    const attempt = updateCalls()[0]?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['agent', 'cli']));
  expect(await runner().bring(nodeA, 'schedule')).toEqual({ kind: 'current', step: 1 });
});

test('neither step reaching the Node leaves it offline, which the schedule tries again', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  open = false;
  const run = runner({ reinstall: unreachedMachine });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(updateStore(database).get(nodeA)?.state).toBe('offline');
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

test('a reinstall waiting for the first desktop login stays offline without asking for recovery', async () => {
  route();
  updateStore(database).recordTarget(nodeA, 'darwin-arm64', 'ssh', at(0));
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-agent-darwin-arm64'), 'agent build');
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-darwin-arm64'), 'cli build');
  const behind = behindStore(database);
  behind.mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  open = false;
  const run = runner({
    reinstall: async () => ({ detail: 'The Agent starts at the next login.', kind: 'unreached' }),
  });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  const detail = behind.get(nodeA)?.detail;
  expect(detail).toContain('next login');
  expect(detail).not.toContain('nor its machine');
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

test('a bound that passes while the Node has no connection open for calls leaves step 1 not reached', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  // The connection closes before the call is answered, and does not open again.
  replyTo = () => {
    open = false;
    return { kind: 'no-answer', reason: 'The Agent connection closed before the answer came.' };
  };
  const run = runner({ reinstall: unreachedMachine, updateCallBoundMs: minutes(5) });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([
    [1, 'unreached'],
    [2, 'unreached'],
  ]);
  expect(updateCalls()).toHaveLength(1);
});

test('an answer the Hub cannot read on an open connection fails the step', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  replyTo = () => answer(500, { error: 'boom' });
  const outcome = await runner({
    reinstall: unreachedMachine,
    updateCallBoundMs: minutes(1),
  }).bring(nodeA, 'schedule');
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(attemptsOf()[0]?.ended?.outcome).toBe('failed');
});

test('a Node revoked while step 1 runs gets no step 2', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['agent', 'cli']));
  const reinstalled: string[] = [];
  const reinstall: Reinstall = async (node) => {
    reinstalled.push(node);
    return { kind: 'placed' };
  };
  duringWait = () => {
    if (nodeCredentials(database).node(nodeA)?.revokedAt === undefined) {
      nodeCredentials(database).revoke(nodeA, at(clock));
    }
  };
  const outcome = await runner({ reinstall, updateCallBoundMs: minutes(1) }).bring(
    nodeA,
    'schedule',
  );
  expect(outcome).toEqual({ kind: 'skipped', reason: 'not-paired' });
  expect(reinstalled).toEqual([]);
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'failed']]);
});

test('a Node paired again while step 1 runs is not held for what its earlier Agent did', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['agent', 'cli']));
  let paired = false;
  duringWait = () => {
    if (!paired) {
      paired = true;
      pairForTest(database, nodeA, at(clock));
    }
  };
  const run = runner({ reinstall: unreachedMachine, updateCallBoundMs: minutes(1) });
  expect(await run.bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'paired-again' });
  expect(updateStore(database).get(nodeA)).toBeUndefined();
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'stopped']]);
  // The steps start over, and the earlier Agent's accepted update says nothing of the one paired now.
  open = false;
  expect(await run.bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'not-reported' });
  clock += 1000;
  report({ agent: oldVersion, cli: oldVersion });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(updateStore(database).get(nodeA)?.notBack).toBeUndefined();
});

test.each([
  ['at the Hub’s version', { agent: hubVersion, cli: hubVersion }],
  ['at an earlier version', { agent: oldVersion, cli: oldVersion }],
])(
  'a machine paired in place of one %s gets no step before its first report, and then the update call',
  async (_what, before) => {
    report(before);
    route();
    clock += minutes(1);
    pairForTest(database, nodeA, at(clock));
    clock += 1000;
    // The new Agent connects before it has reported.
    connectionVersion = oldVersion;
    replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['agent', 'cli']));
    const reinstalled: string[] = [];
    const run = runner({
      reinstall: async (node) => {
        reinstalled.push(node);
        return { kind: 'placed' };
      },
    });
    const warnings: string[] = [];
    const scheduler = updateScheduler({
      calls: connections,
      database,
      runner: run,
      version: hubVersion,
      warn: (message) => warnings.push(message),
    });
    await scheduler.afterOpenForCalls(nodeA);
    await scheduler.sweep();
    expect(nodeStates(database, at(clock)).get(nodeA)?.state).toBe('paired');
    expect(updateStore(database).get(nodeA)).toBeUndefined();

    report({ agent: oldVersion, cli: oldVersion });
    duringWait = () => {
      const attempt = updateCalls()[0]?.manifest?.attempt;
      if (attempt !== undefined) {
        connectionVersion = undefined;
        report({ agent: hubVersion, cli: hubVersion }, [attempt]);
      }
    };
    expect(await run.bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
    expect(updateCalls()).toHaveLength(1);
    expect(updateStore(database).get(nodeA)?.state).toBe('current');
    expect([reinstalled, warnings]).toEqual([[], []]);
  },
);

test('a machine whose build target adoption read gets the steps before its first report', async () => {
  updateStore(database).recordTarget(nodeA, 'linux-x64', 'ssh', at(0));
  connectionVersion = oldVersion;
  replyTo = () => refused('wrong_platform');
  await runner().bring(nodeA, 'schedule');
  expect(updateCalls()).toHaveLength(1);
});

test('a step that a stopped Hub left under way is forgotten with the pairing it was of', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  updateStore(database).startStep(nodeA, hubVersion, 1, newAttemptIdentity(), 'schedule', at(1));
  clock += minutes(1);
  pairForTest(database, nodeA, at(clock));
  expect(await runner().bring(nodeA, 'schedule')).toEqual({
    kind: 'skipped',
    reason: 'not-reported',
  });
  expect(updateStore(database).get(nodeA)).toBeUndefined();
  expect(attemptsOf()[0]?.ended?.outcome).toBe('stopped');
});

test("the behind detail never says an Agent at the Hub's version is not at it", async () => {
  // The Agent is at the version and the CLI is not; an apply refused for it marked the Node behind.
  report({ agent: hubVersion, cli: oldVersion });
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['cli']));
  let during: string | undefined;
  duringWait = () => {
    during ??= behindStore(database).get(nodeA)?.detail;
    const attempt = updateCalls()[0]?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(during).toBe(
    `The Agent reports version ${hubVersion}. The Hub is bringing it to ${hubVersion}: step 1, the update call, is under way.`,
  );
  expect(behindStore(database).get(nodeA)?.detail).toBe(
    `The Agent and the CLI report the Hub's version, ${hubVersion}.`,
  );
});

test('a refreshed behind detail keeps the time of the apply that made the mark', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = () => refused('wrong_platform');
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  clock = 60_000;
  await runner().bring(nodeA, 'schedule');
  const mark = behindStore(database).get(nodeA);
  expect(mark?.detail).toContain('wrong_platform');
  expect(mark?.recordedAt).toBe(at(0));
});

test('no run is pushed while a step is under way, and the refusal says where the steps stand', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = (call) => (call.name === 'status' ? statusOk : accepted(call, ['agent', 'cli']));
  const pusher = runPusher({
    calls: connections,
    database,
    now: () => at(clock),
    version: hubVersion,
  });
  let refusal: unknown;
  let attempt: AttemptIdentity | undefined;
  duringWait = () => {
    attempt ??= updateCalls()[0]?.manifest?.attempt;
    if (refusal === undefined) {
      // The Agent already reports the version, but the step has not succeeded.
      report({ agent: hubVersion, cli: hubVersion });
      refusal = 'pending';
      void (async () => {
        refusal = await pusher.pushRun(nodeA, []);
      })();
      return;
    }
    if (attempt !== undefined && typeof refusal === 'object') {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(refusal).toEqual({
    kind: 'not-pushed',
    reason: {
      agentVersion: hubVersion,
      kind: 'not-at-hub-version',
      update: `The Hub is bringing it to ${hubVersion}: step 1, the update call, is under way.`,
    },
  });
  expect(calls.filter((call) => call.name !== 'update' && call.name !== 'status')).toEqual([]);
});

test('an update call the connection could not take does not starve the Hub of its timers', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  // The connection is open for calls, and the frame could not be sent.
  replyTo = () => ({
    kind: 'not-reached',
    reason: 'The Agent connection could not take the call.',
  });
  const started = Date.now();
  let timerAfterMs: number | undefined;
  const timer = setTimeout(() => {
    timerAfterMs = Date.now() - started;
  }, 20);
  await runner({
    clock: () => Date.now(),
    retryMs: 50,
    sleep: Bun.sleep,
    updateCallBoundMs: 600,
  }).bring(nodeA, 'operator');
  clearTimeout(timer);
  // A 20 ms timer runs long before the step's 600 ms bound when the step yields between calls.
  expect(timerAfterMs).toBeLessThan(300);
  expect(updateCalls().length).toBeLessThan(40);
});

test('a network hold stops both scheduled and requested updates, including SSH reinstall', async () => {
  failedNetworkChange(database, nodeA, at(0));
  route();
  const updates = runner();
  expect(await updates.bring(nodeA, 'schedule')).toEqual({
    kind: 'skipped',
    reason: 'network-held',
  });
  expect(await updates.bring(nodeA, 'operator')).toEqual({
    kind: 'skipped',
    reason: 'network-held',
  });
  expect(calls).toEqual([]);
});

test('a hold that an older Agent names beside a run with no answer stops automatic updates and SSH reinstall', async () => {
  // As after a restore of a copy made during a push: the Agent refuses the withdrawal of a Hub at
  // another version, so the run stays open.
  report({ agent: oldVersion, cli: oldVersion });
  route();
  connectionVersion = oldVersion;
  runUnderWay(false);
  clock = minutes(1);
  const networkHold = { operation: 'scripts.step:route', run: newRunIdentity() };
  report({ agent: oldVersion, cli: oldVersion }, [], undefined, networkHold);
  let reinstalls = 0;
  const updates = runner({
    reinstall: async () => {
      reinstalls += 1;
      return { kind: 'placed' };
    },
  });
  replyTo = () => refused('wrong_platform');
  const held = { kind: 'skipped', reason: 'network-held' };
  expect(await updates.bring(nodeA, 'report')).toEqual(held);
  expect(await updates.bring(nodeA, 'schedule')).toEqual(held);
  expect([updateCalls().length, reinstalls]).toEqual([0, 0]);
  await updates.bring(nodeA, 'operator');
  expect([updateCalls().length, reinstalls]).toEqual([1, 0]);
});

test('an operator can repair a version mismatch under a hold using only the update call', async () => {
  failedNetworkChange(database, nodeA, at(0));
  route();
  connectionVersion = oldVersion;
  const updates = runner({ reinstall: placed });
  expect(await updates.bring(nodeA, 'schedule')).toMatchObject({ reason: 'network-held' });
  replyTo = () => refused('wrong_platform');
  expect(await updates.bring(nodeA, 'operator')).toMatchObject({ kind: 'operator' });
  expect(updateCalls()).toHaveLength(1);
  expect(attemptsOf().map((a) => a.step)).toEqual([1]);
  expect(behindStore(database).get(nodeA)?.detail).toContain('verify-network');
  connectionVersion = '0.6.0';
  expect(await updates.bring(nodeA, 'operator')).toMatchObject({ reason: 'network-downgrade' });
  expect(updateCalls()).toHaveLength(1);
});

test('a successful explicit repair keeps the network hold after the Agent restarts at the Hub version', async () => {
  failedNetworkChange(database, nodeA, at(0));
  connectionVersion = oldVersion;
  let attempt: AttemptIdentity | undefined;
  replyTo = (call) => {
    if (call.name === 'status') {
      return statusOk;
    }
    attempt = call.manifest?.attempt;
    return accepted(call, ['agent', 'cli']);
  };
  duringWait = () => {
    if (attempt) {
      connectionVersion = hubVersion;
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'operator')).toEqual({ kind: 'current', step: 1 });
  expect(behindStore(database).get(nodeA)?.detail).toContain('verify-network');
  expect(await runner().bring(nodeA, 'operator')).toEqual({
    kind: 'skipped',
    reason: 'network-held',
  });
  expect(updateCalls()).toHaveLength(1);
});

test('a Hub restart settles an interrupted version repair without retrying it or blocking a later network release', async () => {
  failedNetworkChange(database, nodeA, at(0));
  const updates = updateStore(database);
  updates.startStep(
    nodeA,
    hubVersion,
    1,
    attemptIdentitySchema.parse(crypto.randomUUID()),
    'operator',
    at(1),
  );
  expect(await runner().bring(nodeA, 'schedule')).toMatchObject({ reason: 'network-held' });
  expect(attemptsOf()[0]?.ended?.outcome).toBe('stopped');
  expect(updates.get(nodeA)?.state).not.toBe('step-1');
  expect(calls).toHaveLength(0);
});

// An Agent that accepts the update call and goes away, as one whose new build cannot start does.
const acceptsAndGoes = (call: Call): Exchange => {
  open = false;
  return accepted(call, ['agent', 'cli']);
};

test('an Agent that accepted the update and never came back waits for the operator, with the way back', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = acceptsAndGoes;
  const outcome = await runner().bring(nodeA, 'schedule');
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(clock).toBe(minutes(15));
  expect(outcome.kind === 'operator' && outcome.failures.join(' ')).toMatch(
    /accepted the update.*asleep.*state folder/su,
  );
  expect(attemptsOf()[0]?.ended?.outcome).toBe('failed');
  expect(updateStore(database).get(nodeA)?.state).toBe('operator');
  expect(behindStore(database).get(nodeA)?.detail).toMatch(/accepted the update.*state folder/su);
  expect(await runner().bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'held' });
});

test('an Agent that staged the CLI alone does not restart, so it is offline when it goes away', async () => {
  report({ agent: hubVersion, cli: oldVersion }, [], agentInstance);
  replyTo = (call) => {
    open = false;
    return accepted(call, ['cli']);
  };
  expect(await runner().bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

// Gives node-a a run that its Agent accepted and has not ended, or whose push got no answer.
function runUnderWay(answered = true): void {
  const runs = runStore(database);
  const run = newRunIdentity();
  runs.recordPending(
    nodeA,
    run,
    log,
    [
      {
        attended: false,
        barrier: false,
        formula: 'procedures.step',
        formulaVersion: 1,
        id: 'procedures.step:one',
        inputs: {},
        requires: [],
      },
    ],
    at(clock),
  );
  if (!answered) {
    runs.recordUnanswered(run, at(clock));
    return;
  }
  runs.recordAccepted(nodeA, run, { digest: 'a'.repeat(64), log, sequence: 1 }, 'push', at(clock));
}

// Ends node-a's run, as its Agent's report does.
const endRun = (): void => {
  database.run('UPDATE run SET ended_at = ? WHERE node = ?', [at(clock), nodeA]);
};

test('no step starts while the Agent works on a run, and the next ask after its end does', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  connectionVersion = oldVersion;
  runUnderWay();
  replyTo = () => refused('wrong_platform');
  const underWay = { kind: 'skipped', reason: 'run-under-way' };
  expect(await runner().bring(nodeA, 'schedule')).toEqual(underWay);
  expect(await runner().bring(nodeA, 'operator')).toEqual(underWay);
  expect(updateCalls()).toEqual([]);
  expect(attemptsOf()).toEqual([]);
  endRun();
  await runner().bring(nodeA, 'report');
  expect(updateCalls()).toHaveLength(1);
});

test('an operator can update a Node whose Agent died part way through a run, and never one that came back to it', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  route();
  connectionVersion = oldVersion;
  open = false;
  runUnderWay();
  const reinstalled: string[] = [];
  const run = runner({
    reinstall: async (node) => {
      reinstalled.push(node);
      return { detail: 'ssh: connect timed out', kind: 'unreached' };
    },
  });
  expect(await run.bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'run-under-way' });
  expect(await run.bring(nodeA, 'operator')).toMatchObject({ kind: 'offline' });
  expect(reinstalled).toEqual([nodeA]);
  duringWait = () => {
    open = true;
  };
  expect(await run.bring(nodeA, 'operator')).toEqual({ kind: 'skipped', reason: 'run-under-way' });
  expect(reinstalled).toEqual([nodeA]);
  expect(updateCalls()).toEqual([]);
});

test('a run the Hub can never hear end does not hold back the update of an Agent below the window', async () => {
  report({ agent: '0.2.0', cli: '0.2.0' });
  connectionVersion = '0.2.0';
  runUnderWay();
  replyTo = () => refused('wrong_platform');
  await runner().bring(nodeA, 'schedule');
  expect(updateCalls()).toHaveLength(1);
});

test('a push with no answer holds the update back only until the Agent reports again', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  connectionVersion = oldVersion;
  clock = minutes(1);
  runUnderWay(false);
  replyTo = () => refused('wrong_platform');
  expect(await runner().bring(nodeA, 'schedule')).toEqual({
    kind: 'skipped',
    reason: 'run-under-way',
  });
  clock = minutes(2);
  report({ agent: oldVersion, cli: oldVersion });
  await runner().bring(nodeA, 'report');
  expect(updateCalls()).toHaveLength(1);
});

test('a Hub that restarts after the Agent accepted gives it the rest of the bound, then asks for the operator', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  replyTo = acceptsAndGoes;
  const first = runner();
  duringWait = () => {
    if (clock >= minutes(5)) {
      first.stop();
    }
  };
  expect(await first.bring(nodeA, 'schedule')).toEqual({ kind: 'stopped' });
  const stoppedAt = clock;
  expect(stoppedAt).toBeLessThan(minutes(6));
  duringWait = undefined;
  expect(await runner().bring(nodeA, 'schedule')).toMatchObject({ kind: 'operator' });
  expect(clock).toBe(minutes(15));
  expect(attemptsOf().map((each) => each.ended?.outcome)).toEqual(['stopped', 'failed']);
});

test('the late report of the new build clears the state by itself, once its Agent answers', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = acceptsAndGoes;
  const run = runner();
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'operator' });
  clock += minutes(600);
  report({ agent: hubVersion, cli: hubVersion }, [attemptsOf()[0]!.attempt]);
  // Its connection is not open yet, so nothing shows that it accepts the Hub's credential.
  await run.bring(nodeA, 'report');
  expect(updateStore(database).get(nodeA)?.state).toBe('operator');
  open = true;
  replyTo = () => statusOk;
  expect(await run.bring(nodeA, 'schedule')).toEqual({ kind: 'skipped', reason: 'at-version' });
  expect(updateStore(database).get(nodeA)?.state).toBe('current');
  expect(behindStore(database).get(nodeA)?.detail).toBe(
    `The Agent and the CLI report the Hub's version, ${hubVersion}.`,
  );
  expect(attemptsOf()).toHaveLength(1);
});

test('an older Agent put back by hand is not sent the same build again until the operator asks', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = acceptsAndGoes;
  const run = runner();
  await run.bring(nodeA, 'schedule');
  clock += minutes(1);
  open = true;
  connectionVersion = oldVersion;
  report({ agent: oldVersion, cli: oldVersion });
  expect(await run.bring(nodeA, 'report')).toEqual({ kind: 'skipped', reason: 'held' });
  expect(updateCalls()).toHaveLength(1);
  const detail = behindStore(database).get(nodeA)?.detail;
  expect(detail).not.toContain('asleep');
  expect(detail).toContain('handspike-hub node update node-a');
});

// The schedule of a Hub at `version`, over the same database.
function hubAt(version: string, warnings: string[] = [], reinstall?: Reinstall) {
  mkdirSync(join(buildsFolder, version), { recursive: true });
  for (const name of ['handspike-agent-linux-x64', 'handspike-linux-x64']) {
    writeFileSync(join(buildsFolder, version, name), `${name} ${version}`);
  }
  return updateScheduler({
    calls: connections,
    database,
    runner: runner({
      builds: hubBuilds(buildsFolder, version),
      version,
      ...(reinstall === undefined ? {} : { reinstall }),
    }),
    version,
    warn: (text) => void warnings.push(text),
  });
}

const versionsSent = () => updateCalls().map((call) => call.manifest?.version);

test.each([
  ['no SSH route', false],
  ['an SSH route that does not reach it', true],
])(
  'an Agent away since it accepted an earlier version waits for the operator, and gets the Hub’s version once it reports, with %s',
  async (_why, routed) => {
    report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
    replyTo = acceptsAndGoes;
    await hubAt('0.5.2').sweep();
    if (routed) {
      route();
    }
    const warnings: string[] = [];
    const next = hubAt('0.5.3', warnings, unreachedMachine);
    await next.sweep();
    await next.sweep();
    const away = updateStore(database).get(nodeA);
    expect(away?.state).toBe('operator');
    expect(describeUpdate(away, '0.5.3')).toMatch(/accepted the update to 0\.5\.2.*asleep/su);
    expect(warnings).toHaveLength(1);
    expect(versionsSent()).toEqual(['0.5.2']);
    open = true;
    connectionVersion = '0.5.2';
    report({ agent: '0.5.2', cli: '0.5.2' });
    await next.sweep();
    expect(versionsSent()).toEqual(['0.5.2', '0.5.3']);
  },
);

test('an Agent back from an earlier version stays held when a step at the Hub’s version reached the machine and failed', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  replyTo = acceptsAndGoes;
  await hubAt('0.5.2').sweep();
  route();
  const next = hubAt('0.5.3', [], async () => ({ detail: 'The disk is full.', kind: 'failed' }));
  await next.sweep();
  open = true;
  connectionVersion = '0.5.2';
  report({ agent: '0.5.2', cli: '0.5.2' });
  await next.sweep();
  expect(updateStore(database).get(nodeA)?.state).toBe('operator');
  expect(versionsSent()).toEqual(['0.5.2']);
});
