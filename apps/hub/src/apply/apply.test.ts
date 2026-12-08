import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { runsPath, withdrawPath } from '@handspike/api/paths.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Server } from 'bun';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import { runPusher } from '../runs/push.js';
import { describeApplyRefusal, applyPlan } from './apply.js';
import type { ApplyRefusal } from './apply.js';
import { at, nodeReporter } from './fixture.js';
import type { HeldOperation, NodePlan } from './plan.js';
import { takePushLock } from './push-lock.js';

// Applying a plan to a Node (ADR-0031): the locked push, from a real database to a real server on
// the loopback standing in for the Node's Agent.

const hubVersion = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');

const operation = (id: string): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 2,
  id,
  inputs: { path: id },
  requires: [],
});

type Call = { path: string; body: { run?: string } };
type Answer = { status: number; body: unknown } | ((body: { run: string }) => Response) | 'hang';

let database: Database;
let locks = '';
let server: Server<undefined> | undefined;
let calls: Call[] = [];
let answers: Record<string, Answer> = {};
let reporter: ReturnType<typeof nodeReporter>;

// The Agent accepts a push at an entry past those the Hub holds.
const accept: Answer = (body) =>
  Response.json(
    {
      entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
      outcome: 'accepted',
      run: body.run,
    },
    { status: 202 },
  );

beforeEach(() => {
  const directory = makeScratchDirectory('hub-apply');
  database = openDatabase(join(directory, 'hub.db'));
  locks = join(directory, 'push');
  calls = [];
  answers = { [runsPath]: accept };
  server = Bun.serve({
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { run: string };
      calls.push({ body, path });
      const answer = answers[path] ?? { body: {}, status: 404 };
      if (answer === 'hang') {
        await Bun.sleep(500);
        return new Response('late', { status: 500 });
      }
      return typeof answer === 'function'
        ? answer(body)
        : Response.json(answer.body, { status: answer.status });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  nodeCredentials(database).pair(nodeA, at(0), `http://127.0.0.1:${server.port}`);
  reporter = nodeReporter(database, nodeA);
  reporter.report({ version: hubVersion });
});

afterEach(async () => {
  await server?.stop(true);
  database.close();
});

const context = (timeoutMs = 1000) => ({
  checkout: '',
  database,
  now: () => at(10),
  pushLocks: locks,
  pusher: runPusher({
    database,
    now: () => at(10),
    sleep: async () => {},
    timeoutMs,
    version: hubVersion,
    withdrawAttempts: 1,
    withdrawDelayMs: 0,
  }),
});

// A plan for `node` as of its stored state, sending `run` and holding `held`.
function planOf(run: readonly RunOperation[], held: readonly HeldOperation[] = []): NodePlan {
  const state = nodeStateStore(database).get(nodeA);
  return {
    basis: { log: reporter.log, sequence: state?.sequence ?? 0 },
    cannotApply: [],
    changes: [],
    held,
    node: nodeA,
    plannedAt: at(5),
    run: run.map((each) => ({ description: `write ${each.id}`, operation: each })),
  };
}

const behind = () => behindStore(database).get(nodeA);
const heldOp: HeldOperation = {
  description: 'write held',
  id: 'files.file:held',
  reason: { kind: 'attended' },
};

test('a plan with nothing to do clears the Node, unless a mark is newer than the plan', async () => {
  behindStore(database).mark(nodeA, 'held', 'Held.', undefined, at(1));
  expect(await applyPlan(context(), planOf([]))).toEqual({
    behind: 'cleared',
    kind: 'nothing-to-do',
  });
  expect(behind()).toBeUndefined();
  behindStore(database).mark(nodeA, 'held', 'Held.', undefined, at(7));
  expect(await applyPlan(context(), planOf([]))).toEqual({ behind: 'kept', kind: 'nothing-to-do' });
  expect(behind()).toBeDefined();
  expect(calls).toEqual([]);
});

test('a plan that only holds operations marks the Node held and pushes nothing', async () => {
  const result = await applyPlan(context(), planOf([], [heldOp]));
  expect(result).toEqual({ held: [heldOp], kind: 'all-held' });
  expect(behind()).toMatchObject({ reason: 'held' });
  expect(calls).toEqual([]);
});

test('a push marks the Node applying, naming the run, before the run is recorded', async () => {
  // What the Hub held when the Agent got the push, the run being recorded by then.
  let heldAtPush: { behind: unknown; recorded: boolean } | undefined;
  answers[runsPath] = (body) => {
    heldAtPush = {
      behind: behind(),
      recorded: runStore(database).list(nodeA).length === 1,
    };
    return accept(body);
  };
  const result = await applyPlan(context(), planOf([operation('files.file:a')], [heldOp]));
  expect(result.kind).toBe('pushed');
  if (result.kind !== 'pushed') {
    return;
  }
  expect(result.held).toEqual([heldOp]);
  expect(heldAtPush).toEqual({
    behind: expect.objectContaining({ reason: 'applying', run: result.run }),
    recorded: true,
  });
  expect(behind()).toMatchObject({ reason: 'applying', run: result.run, since: at(10) });
  expect(runStore(database).get(result.run)?.outcome).toBe('accepted');
  expect(calls.map((call) => call.path)).toEqual([runsPath]);
});

test('a held push lock gives push-under-way, and writes nothing and calls nothing', async () => {
  behindStore(database).mark(nodeA, 'applying', 'Pushing.', undefined, at(1));
  const before = behind();
  const lock = takePushLock(locks, nodeA);
  const pushing = await applyPlan(context(), planOf([operation('files.file:a')]));
  const clearing = await applyPlan(context(), planOf([]));
  const holding = await applyPlan(context(), planOf([], [heldOp]));
  lock?.release();
  for (const result of [pushing, clearing, holding]) {
    expect(result).toEqual({
      behind: true,
      kind: 'not-pushed',
      refusal: { kind: 'push-under-way' },
    });
  }
  expect(behind()).toEqual(before);
  expect(calls).toEqual([]);
});

test('an all-held plan while a run is in progress leaves that run’s record alone', async () => {
  const run = newRunIdentity();
  const store = runStore(database);
  behindStore(database).mark(nodeA, 'applying', `Run ${run} is being pushed.`, run, at(1));
  store.recordPending(nodeA, run, reporter.log, [operation('files.file:old')], at(1));
  store.recordAccepted(
    nodeA,
    run,
    { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
    'push',
    at(2),
  );
  const result = await applyPlan(context(), planOf([], [heldOp]));
  expect(result).toMatchObject({ kind: 'not-pushed', refusal: { kind: 'run-in-progress', run } });
  expect(behind()).toMatchObject({ run, since: at(1) });
  expect(behind()?.reason).not.toBe('held');
});

test('the push lock is released after the apply', async () => {
  await applyPlan(context(), planOf([operation('files.file:a')]));
  const lock = takePushLock(locks, nodeA);
  expect(lock).toBeDefined();
  lock?.release();
});

test('a stale pending run is held as unanswered and withdrawn before the push', async () => {
  const stale = newRunIdentity();
  runStore(database).recordPending(
    nodeA,
    stale,
    reporter.log,
    [operation('files.file:old')],
    at(1),
  );
  answers[withdrawPath] = {
    body: {
      entry: { digest: 'd'.repeat(64), log: reporter.log, sequence: 999 },
      outcome: 'withdrawn',
      run: stale,
    },
    status: 200,
  };
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result.kind).toBe('pushed');
  expect(calls.map((call) => call.path)).toEqual([withdrawPath, runsPath]);
  expect(runStore(database).get(stale)?.outcome).toBe('withdrawn');
});

test('a stale run the Agent does not answer for is an unanswered run, and the Node is behind', async () => {
  const stale = newRunIdentity();
  runStore(database).recordPending(
    nodeA,
    stale,
    reporter.log,
    [operation('files.file:old')],
    at(1),
  );
  answers[withdrawPath] = 'hang';
  const result = await applyPlan(context(50), planOf([operation('files.file:a')]));
  expect(result).toEqual({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'unanswered-run', run: stale },
  });
  expect(behind()).toMatchObject({ reason: 'unanswered-run' });
});

test('a run the Agent still carries is a run in progress, and nothing is pushed', async () => {
  const run = newRunIdentity();
  const store = runStore(database);
  store.recordPending(nodeA, run, reporter.log, [operation('files.file:old')], at(1));
  store.recordAccepted(
    nodeA,
    run,
    { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
    'push',
    at(2),
  );
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toEqual({
    behind: true,
    kind: 'not-pushed',
    refusal: { carriedBy: 'agent', kind: 'run-in-progress', run },
  });
  expect(behind()).toMatchObject({ reason: 'run-in-progress', run });
  expect(calls).toEqual([]);
});

test('a run the Hub carries out itself that has not ended is a run in progress', async () => {
  const run = newRunIdentity();
  hubRunStore(database).record(
    nodeA,
    run,
    [
      {
        account: 'root',
        attended: false,
        barrier: false,
        formula: 'adoption.user',
        formulaVersion: 1,
        login: 'bootstrap',
        operation: 'one',
        requires: [],
      },
    ],
    at(1),
  );
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    kind: 'not-pushed',
    refusal: { carriedBy: 'hub', kind: 'run-in-progress', run },
  });
});

test('a state that moved since the plan gives state-moved, and records nothing', async () => {
  const plan = planOf([operation('files.file:a')]);
  reporter.report({
    observed: {
      files: { data: { files: [] }, provider: 'files', status: 'captured', summary: 's' },
    },
    version: hubVersion,
  });
  expect(await applyPlan(context(), plan)).toEqual({
    behind: false,
    kind: 'not-pushed',
    refusal: { kind: 'state-moved' },
  });
  expect(behind()).toBeUndefined();
  expect(calls).toEqual([]);
});

test('a plan of an older state with nothing to do or only held operations leaves the behind record alone', async () => {
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(1));
  const nothing = planOf([]);
  const onlyHeld = planOf([], [heldOp]);
  reporter.report({
    observed: {
      files: { data: { files: [] }, provider: 'files', status: 'captured', summary: 's' },
    },
    version: hubVersion,
  });
  const before = behind();
  const refused = { behind: true, kind: 'not-pushed', refusal: { kind: 'state-moved' } };
  expect(await applyPlan(context(), nothing)).toEqual(refused);
  expect(behind()).toEqual(before);
  expect(await applyPlan(context(), onlyHeld)).toEqual(refused);
  expect(behind()).toEqual(before);
  expect(calls).toEqual([]);
});

test('a state reported in another log since the plan gives state-moved', async () => {
  const plan = planOf([operation('files.file:a')]);
  const sequence = nodeStateStore(database).get(nodeA)?.sequence;
  // The Node starts a new log, reporting as many entries as the plan's basis holds.
  const other = nodeReporter(database, nodeA);
  other.report({ version: hubVersion });
  expect(nodeStateStore(database).get(nodeA)?.sequence).toBe(sequence);
  expect(await applyPlan(context(), plan)).toMatchObject({
    kind: 'not-pushed',
    refusal: { kind: 'state-moved' },
  });
  expect(calls).toEqual([]);
});

test('a push withdrawn after it got no answer is not reported as pushed', async () => {
  answers[runsPath] = 'hang';
  answers[withdrawPath] = (body) =>
    Response.json(
      {
        entry: { digest: 'd'.repeat(64), log: reporter.log, sequence: 999 },
        outcome: 'withdrawn',
        run: body.run,
      },
      { status: 200 },
    );
  const result = await applyPlan(context(50), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'no-answer', outcome: 'withdrawn' },
  });
  expect(behind()).toMatchObject({ reason: 'unreached' });
});

test('an Agent that is not at the Hub’s version gets no push, and the Node is behind', async () => {
  reporter.report({ version: '0.3.0' });
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
  });
  expect(behind()).toMatchObject({ reason: 'not-at-hub-version' });
});

test('a Node whose pairing was revoked gets no push and no mark', async () => {
  nodeCredentials(database).revoke(nodeA, at(3));
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toEqual({ behind: false, kind: 'not-pushed', refusal: { kind: 'not-paired' } });
  expect(behind()).toBeUndefined();
  expect(calls).toEqual([]);
});

test('an Agent that refuses the push leaves the Node unreached, with the run', async () => {
  answers[runsPath] = { body: { code: 'too_many_runs' }, status: 503 };
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'agent-refused', refusal: 'too_many_runs' },
  });
  const run =
    result.kind === 'not-pushed' && 'run' in result.refusal ? result.refusal.run : undefined;
  expect(behind()).toMatchObject({ reason: 'unreached', run });
});

test('a push the Agent does not answer leaves the Node unreached', async () => {
  answers[runsPath] = 'hang';
  answers[withdrawPath] = 'hang';
  const result = await applyPlan(context(50), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'no-answer', outcome: 'unanswered' },
  });
  expect(behind()).toMatchObject({ reason: 'unreached' });
});

test('every refusal has a sentence naming the Node', () => {
  const run = newRunIdentity();
  const refusals: ApplyRefusal[] = [
    { kind: 'not-paired' },
    { kind: 'no-agent-address' },
    { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
    { kind: 'unanswered-run', run },
    { detail: 'too big', kind: 'malformed' },
    { kind: 'push-under-way' },
    { carriedBy: 'agent', kind: 'run-in-progress', run },
    { carriedBy: 'hub', kind: 'run-in-progress', run },
    { kind: 'state-moved' },
    { kind: 'agent-refused', refusal: 'too_many_runs', run },
    { kind: 'no-answer', outcome: 'unanswered', run },
    { kind: 'no-answer', outcome: 'withdrawn', run },
  ];
  for (const refusal of refusals) {
    expect(describeApplyRefusal(refusal, nodeA, hubVersion)).toContain('node-a');
  }
  expect(
    describeApplyRefusal({ agentVersion: '0.3.0', kind: 'not-at-hub-version' }, nodeA, hubVersion),
  ).toContain('0.3.0');
  expect(
    describeApplyRefusal({ agentVersion: '0.3.0', kind: 'not-at-hub-version' }, nodeA, hubVersion),
  ).toContain(hubVersion);
  expect(
    describeApplyRefusal({ carriedBy: 'hub', kind: 'run-in-progress', run }, nodeA, hubVersion),
  ).toContain('node adopt');
  expect(describeApplyRefusal({ kind: 'state-moved' }, nodeA, hubVersion)).toContain('apply again');
});
