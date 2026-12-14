import type { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  attemptIdentitySchema,
  instanceIdentitySchema,
  logIdentitySchema,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { AttemptIdentity, InstanceIdentity } from '@handspike/api/identity.js';
import { statusPath, updatePath } from '@handspike/api/paths.js';
import { reportSchema } from '@handspike/api/report.js';
import { updateManifestSchema } from '@handspike/api/update.js';
import type { UpdateManifest } from '@handspike/api/update.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { pushLockFolder, takePushLock } from '../apply/push-lock.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { updateStore } from '../database/updates.js';
import type { Fetch } from '../runs/agent-client.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { hubBuilds } from './builds.js';
import { updateRunner } from './runner.js';
import type { Reinstall, UpdateRunnerSettings } from './runner.js';

// The Hub's update steps (ADR-0040, ADR-0041) against a stand-in Agent answering through `fetch`,
// on a hand-driven clock: every wait moves the clock and lets the stand-in report.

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

type Call = { path: string; manifest?: UpdateManifest; parts: string[] };
let calls: Call[] = [];
type Reply = { status: number; body: unknown } | { error: string; code?: string };
let replyTo: (call: Call) => Reply;

// The Agent's report, naming `completed` attempts and `versions`, from `instance`.
function report(
  versions: Versions,
  completed: readonly AttemptIdentity[] = [],
  instance: InstanceIdentity = newInstanceIdentity(),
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
      versions: { ...versions, target: 'linux-x64' },
    }),
  );
}

const fetch: Fetch = async (url, init) => {
  const request = new Request(url, init);
  const path = new URL(url).pathname;
  const call: Call = { parts: [], path };
  if (path === updatePath) {
    const form = await request.formData();
    call.parts = [...form.keys()];
    const manifest = form.get('manifest');
    call.manifest = updateManifestSchema.parse(
      JSON.parse(typeof manifest === 'string' ? manifest : ''),
    );
  }
  calls.push(call);
  const reply = replyTo(call);
  if ('error' in reply) {
    throw Object.assign(new Error(reply.error), { code: reply.code });
  }
  return Response.json(reply.body, { status: reply.status });
};

const agentInstance = instanceIdentitySchema.parse('1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e');

// A status call answered 200 for node-a at the Hub's version.
const statusOk: Reply = {
  body: { instance: agentInstance, node: nodeA, program: 'agent', version: hubVersion },
  status: 200,
};

const accepted = (call: Call, staged: string[]): Reply => ({
  body: {
    attempt: call.manifest?.attempt,
    instance: agentInstance,
    outcome: 'accepted',
    staged,
    version: call.manifest?.version,
  },
  status: 202,
});

const refused = (reason: string): Reply => ({
  body: { detail: `Refused: ${reason}.`, instance: agentInstance, outcome: 'refused', reason },
  status: 422,
});

function runner(extra: Partial<UpdateRunnerSettings> = {}) {
  return updateRunner({
    builds: hubBuilds(buildsFolder, hubVersion),
    clock: () => clock,
    database,
    fetch,
    now: () => at(clock),
    pollMs: 1000,
    pushLocks: pushLockFolder(databasePath),
    pushWaitMs: 5000,
    retryMs: 10_000,
    sleep: async (ms) => {
      clock += ms;
      duringWait?.();
    },
    updateLocks: join(databasePath, '..', 'update'),
    version: hubVersion,
    ...extra,
  });
}

const attemptsOf = () => updateStore(database).attempts(nodeA);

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
  pairForTest(database, nodeA, at(0), 'http://127.0.0.1:7421');
  buildsFolder = join(folder, 'builds');
  mkdirSync(join(buildsFolder, hubVersion), { recursive: true });
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-agent-linux-x64'), 'agent build');
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-linux-x64'), 'cli build');
  clock = 0;
  calls = [];
  duringWait = undefined;
  replyTo = () => ({ body: {}, status: 404 });
});

test('step 1 succeeds on a report from the new instance naming its attempt, after a 200 from status', async () => {
  report({ agent: oldVersion, cli: oldVersion }, [], agentInstance);
  let attempt: AttemptIdentity | undefined;
  replyTo = (call) => {
    if (call.path === statusPath) {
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
  const update = calls.find((call) => call.path === updatePath);
  expect(update?.parts).toEqual(['manifest', 'agent', 'cli']);
  expect(update?.manifest).toMatchObject({ target: 'linux-x64', version: hubVersion });
  expect(calls.filter((call) => call.path === statusPath)).toHaveLength(1);
  expect(updateStore(database).get(nodeA)).toMatchObject({ state: 'current', version: hubVersion });
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([[1, 'succeeded']]);
});

test('a binary already at the version is left out, and not_at_version gets one more call with both', async () => {
  report({ agent: hubVersion, cli: oldVersion });
  replyTo = (call) => {
    if (call.path === statusPath) {
      return statusOk;
    }
    if (call.manifest?.binaries.agent === undefined) {
      return refused('not_at_version');
    }
    return accepted(call, ['cli']);
  };
  duringWait = () => {
    const attempt = calls.find((call) => call.manifest !== undefined)?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  expect(await runner().bring(nodeA, 'report')).toEqual({ kind: 'current', step: 1 });
  const parts = calls.filter((call) => call.path === updatePath).map((call) => call.parts);
  expect(parts).toEqual([
    ['manifest', 'cli'],
    ['manifest', 'agent', 'cli'],
  ]);
  const attempts = calls.flatMap((call) => call.manifest?.attempt ?? []);
  expect(new Set(attempts).size).toBe(1);
});

test('a 426 or a 401 fails step 1 at once, and step 2 runs', async () => {
  for (const [status, body] of [
    [
      426,
      {
        accepted: { from: '0.4.0', to: '0.4.0' },
        code: 'version_unsupported',
        receiver: 'agent/0.4.0',
        remedy: 'Bring the Agent to the version.',
        sender: 'hub/0.5.2',
      },
    ],
    [401, { code: 'unauthorized' }],
  ] as const) {
    report({ agent: oldVersion, cli: oldVersion });
    calls = [];
    replyTo = () => ({ body, status });
    let reinstalled: AttemptIdentity | undefined;
    const reinstall: Reinstall = async (_node, attempt) => {
      reinstalled = attempt;
      return { kind: 'placed' };
    };
    duringWait = () => {
      if (reinstalled !== undefined) {
        replyTo = () => statusOk;
        report({ agent: hubVersion, cli: hubVersion }, [reinstalled]);
      }
    };
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case after the last.
    expect(await runner({ reinstall }).bring(nodeA, 'schedule')).toEqual({
      kind: 'current',
      step: 2,
    });
    expect(calls.filter((call) => call.path === updatePath)).toHaveLength(1);
    const [first, second] = attemptsOf().slice(-2);
    expect(first?.ended?.outcome).toBe('failed');
    expect(first?.ended?.at).toBe(first?.startedAt);
    expect(second?.ended?.outcome).toBe('succeeded');
  }
});

test('update_under_way and no answer are called again within the bound; the bound fails the step', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  const replies: Reply[] = [
    refused('update_under_way'),
    { error: 'socket hang up' },
    { body: { error: 'boom' }, status: 500 },
  ];
  replyTo = () => replies.shift() ?? { error: 'socket hang up' };
  const outcome = await runner({ updateCallBoundMs: minutes(1) }).bring(nodeA, 'report');
  expect(outcome).toMatchObject({ kind: 'operator' });
  // Called at 0, 10, 20, 30, 40, and 50 seconds, then the minute passed.
  expect(calls.filter((call) => call.path === updatePath)).toHaveLength(6);
  expect(attemptsOf()[0]?.ended).toMatchObject({ outcome: 'failed' });
  expect(attemptsOf()[0]?.ended?.detail).toMatch(/no answer within 60 seconds/u);
  expect(attemptsOf()[1]?.ended?.detail).toBe('This Hub cannot reach the machine over SSH.');
});

test('a refusal fails step 1 at once; a report naming another attempt or another version never succeeds', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = (call) => (call.path === statusPath ? statusOk : refused('wrong_platform'));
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
  expect(calls.filter((call) => call.path === statusPath)).toHaveLength(0);
  expect(updateStore(database).get(nodeA)).toMatchObject({ state: 'operator' });
});

test('a step succeeds only once the status call answers 200', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  let status: Reply = { body: { code: 'unauthorized' }, status: 401 };
  replyTo = (call) => (call.path === statusPath ? status : accepted(call, ['agent', 'cli']));
  duringWait = () => {
    const attempt = calls.findLast((call) => call.manifest !== undefined)?.manifest?.attempt;
    if (attempt !== undefined) {
      report({ agent: hubVersion, cli: hubVersion }, [attempt]);
    }
  };
  const failing = await runner({
    reinstallBoundMs: minutes(1),
    updateCallBoundMs: minutes(1),
  }).bring(nodeA, 'report');
  expect(failing).toMatchObject({ kind: 'operator' });
  expect(calls.filter((call) => call.path === statusPath).length).toBeGreaterThan(1);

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
  expect(calls.filter((call) => call.path === updatePath)).toHaveLength(1);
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

test('neither step reaching the Node leaves it offline, which the schedule tries again', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = () => ({ code: 'ECONNREFUSED', error: 'connection refused' });
  const run = runner({ reinstall: unreachedMachine, updateCallBoundMs: minutes(1) });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(updateStore(database).get(nodeA)?.state).toBe('offline');
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

test('a reinstall waiting for the first desktop login stays offline without asking for recovery', async () => {
  updateStore(database).recordTarget(nodeA, 'darwin-arm64', 'ssh', at(0));
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-agent-darwin-arm64'), 'agent build');
  writeFileSync(join(buildsFolder, hubVersion, 'handspike-darwin-arm64'), 'cli build');
  const behind = behindStore(database);
  behind.mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = () => ({ code: 'ECONNREFUSED', error: 'connection refused' });
  const run = runner({
    reinstall: async () => ({ detail: 'The Agent starts at the next login.', kind: 'unreached' }),
  });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  const detail = behind.get(nodeA)?.detail;
  expect(detail).toContain('next login');
  expect(detail).not.toContain('nor its machine');
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
});

test('an update call that never gets a response counts as not reaching the Agent', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  // An Agent that drops packets: each call ends only when its bound aborts it, with no response.
  const silent: Fetch = async (url, init) => {
    calls.push({ parts: [], path: new URL(url).pathname });
    if (init.signal === undefined || init.signal === null) {
      throw new Error('The call has no bound.');
    }
    await once(init.signal, 'abort');
    throw init.signal.reason;
  };
  const run = runner({ fetch: silent, reinstall: unreachedMachine, updateCallBoundMs: 300 });
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(updateStore(database).get(nodeA)?.state).toBe('offline');
  expect(attemptsOf().map((each) => [each.step, each.ended?.outcome])).toEqual([
    [1, 'unreached'],
    [2, 'unreached'],
  ]);
  calls = [];
  expect(await run.bring(nodeA, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(calls.filter((call) => call.path === updatePath)).toHaveLength(1);
});

test('an answer the Hub cannot read still shows the Agent was reached', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = () => ({ body: { error: 'boom' }, status: 500 });
  const outcome = await runner({
    reinstall: unreachedMachine,
    updateCallBoundMs: minutes(1),
  }).bring(nodeA, 'schedule');
  expect(outcome).toMatchObject({ kind: 'operator' });
  expect(attemptsOf()[0]?.ended?.outcome).toBe('failed');
});

test('a Node revoked while step 1 runs gets no step 2', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = (call) => (call.path === statusPath ? statusOk : accepted(call, ['agent', 'cli']));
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

test("the behind detail never says an Agent at the Hub's version is not at it", async () => {
  // The Agent is at the version and the CLI is not; an apply refused for it marked the Node behind.
  report({ agent: hubVersion, cli: oldVersion });
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(0));
  replyTo = (call) => (call.path === statusPath ? statusOk : accepted(call, ['cli']));
  let during: string | undefined;
  duringWait = () => {
    during ??= behindStore(database).get(nodeA)?.detail;
    const attempt = calls.find((call) => call.manifest !== undefined)?.manifest?.attempt;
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

test('no run is pushed while a step is under way, and the refusal says where the steps stand', async () => {
  report({ agent: oldVersion, cli: oldVersion });
  replyTo = (call) => (call.path === statusPath ? statusOk : accepted(call, ['agent', 'cli']));
  const agentCalls = scriptedCalls({
    answer: () => ({ kind: 'no-answer', reason: '' }),
    version: hubVersion,
  });
  const pusher = runPusher({
    calls: agentCalls,
    database,
    now: () => at(clock),
    version: hubVersion,
  });
  let refusal: unknown;
  let attempt: AttemptIdentity | undefined;
  duringWait = () => {
    attempt ??= calls.find((call) => call.manifest !== undefined)?.manifest?.attempt;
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
  expect(calls.filter((call) => call.path !== updatePath && call.path !== statusPath)).toEqual([]);
  expect(agentCalls.sent).toEqual([]);
});
