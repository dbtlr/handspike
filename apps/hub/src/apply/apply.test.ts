import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newAttemptIdentity, newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readActivity } from '../database/activity.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { pairingOf } from '../database/pairing.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import { updateStore } from '../database/updates.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { applyPlan } from './apply.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode } from './plan.js';
import type { HeldOperation, NodePlan, PlanRow } from './plan.js';
import { takePushLock } from './push-lock.js';

// Applying a plan to a Node: the locked push, from a real database over scripted Agent
// connections standing in for the Node's.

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

type Name = 'run' | 'withdraw';
type Call = { name: Name; body: { run?: string } };
type Reply = { status: number; body: unknown };
type Answer = Reply | ((body: { run: string }) => Reply) | 'hang';

let database: Database;
let locks = '';
let calls: Call[] = [];
let answers: Partial<Record<Name, Answer>> = {};
// Whether the Node has a connection open for calls, and the version it names.
let open = true;
let connectionVersion: string | undefined;
let reporter: ReturnType<typeof nodeReporter>;

// The Agent accepts a push at an entry past those the Hub holds.
const accept: Answer = (body) => ({
  body: {
    entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
    outcome: 'accepted',
    run: body.run,
  },
  status: 202,
});

// The scripted Agent connections, which record each call and answer it as `answers` says.
const connections = () =>
  scriptedCalls({
    agentVersion: () => (open ? (connectionVersion ?? hubVersion) : undefined),
    answer: ({ body, name }) => {
      const sent = body as { run: string };
      calls.push({ body: sent, name: name as Name });
      const answer = answers[name as Name] ?? { body: {}, status: 404 };
      if (answer === 'hang') {
        return { kind: 'no-answer', reason: 'The Agent did not answer within 50 ms.' };
      }
      const reply = typeof answer === 'function' ? answer(sent) : answer;
      return { body: reply.body, kind: 'answer', status: reply.status };
    },
    open: () => open,
    version: hubVersion,
  });

beforeEach(() => {
  const directory = makeScratchDirectory('hub-apply');
  database = openDatabase(join(directory, 'hub.db'));
  locks = join(directory, 'push');
  calls = [];
  answers = { run: accept };
  open = true;
  connectionVersion = undefined;
  pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report({ version: hubVersion });
});

afterEach(() => {
  database.close();
});

const context = (timeoutMs = 1000) => ({
  checkout: '',
  database,
  now: () => at(10),
  pushLocks: locks,
  pusher: runPusher({
    calls: connections(),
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
    pairing: pairingOf(database, nodeA),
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
  answers.run = (body) => {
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
  expect(calls.map((call) => call.name)).toEqual(['run']);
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
  answers.withdraw = {
    body: {
      entry: { digest: 'd'.repeat(64), log: reporter.log, sequence: 999 },
      outcome: 'withdrawn',
      run: stale,
    },
    status: 200,
  };
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result.kind).toBe('pushed');
  expect(calls.map((call) => call.name)).toEqual(['withdraw', 'run']);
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
  answers.withdraw = 'hang';
  const result = await applyPlan(context(50), planOf([operation('files.file:a')]));
  expect(result).toEqual({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'unanswered-run', run: stale },
  });
  expect(behind()).toMatchObject({ reason: 'unanswered-run' });
});

test('an apply under a network hold settles a run whose push got no answer, and refuses for the hold', async () => {
  const run = newRunIdentity();
  const store = runStore(database);
  store.recordPending(nodeA, run, reporter.log, [operation('files.file:old')], at(1));
  store.recordUnanswered(run, at(2));
  const networkHold = { operation: 'scripts.step:route', run: newRunIdentity() };
  reporter.report({ networkHold, version: hubVersion });
  const refusedForHold = {
    kind: 'not-pushed',
    refusal: { detail: expect.stringContaining('verify-network'), kind: 'malformed' },
  };
  // An Agent that does not answer leaves the run open, and the hold is still the reason given.
  answers = { withdraw: 'hang' };
  const plan = planOf([operation('files.file:a')]);
  expect(await applyPlan(context(), plan)).toMatchObject(refusedForHold);
  expect(store.get(run)?.outcome).toBe('unanswered');
  answers = {
    withdraw: (body) => ({
      body: {
        entry: { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
        outcome: 'withdrawn',
        run: body.run,
      },
      status: 200,
    }),
  };
  expect(await applyPlan(context(), plan)).toMatchObject(refusedForHold);
  expect(store.get(run)?.outcome).toBe('withdrawn');
  expect(calls.map(({ name }) => name)).toEqual(['withdraw', 'withdraw']);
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
  answers.run = 'hang';
  answers.withdraw = (body) => ({
    body: {
      entry: { digest: 'd'.repeat(64), log: reporter.log, sequence: 999 },
      outcome: 'withdrawn',
      run: body.run,
    },
    status: 200,
  });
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

test('an Agent at the Hub’s version while a step is under way is not said to be behind it', async () => {
  updateStore(database).startStep(nodeA, hubVersion, 1, newAttemptIdentity(), 'report', at(3));
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    refusal: { agentVersion: hubVersion, kind: 'not-at-hub-version' },
  });
  expect(behind()?.detail).toBe(
    `The Agent reports version ${hubVersion}. The Hub is bringing it to ${hubVersion}: step 1, the update call, is under way.`,
  );
});

test('a Node whose pairing was revoked gets no push and no mark', async () => {
  nodeCredentials(database).revoke(nodeA, at(3));
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toEqual({ behind: false, kind: 'not-pushed', refusal: { kind: 'not-paired' } });
  expect(behind()).toBeUndefined();
  expect(calls).toEqual([]);
});

test('a push whose pairing ends before its answer leaves the next pairing owed nothing', async () => {
  answers.run = () => {
    pairForTest(database, nodeA, at(8));
    return { body: { code: 'too_many_runs' }, status: 503 };
  };
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({ behind: false, kind: 'not-pushed' });
  expect(behind()).toBeUndefined();
  expect(runStore(database).list(nodeA)).toMatchObject([{ outcome: 'withdrawn' }]);
});

test('a plan made under an earlier pairing is pushed and recorded under no other', async () => {
  const plan = planOf([operation('files.file:a')]);
  pairForTest(database, nodeA, at(8));
  expect(await applyPlan(context(), plan)).toMatchObject({
    behind: false,
    kind: 'not-pushed',
    refusal: { kind: 'state-moved' },
  });
  expect(calls).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});

test('an Agent that refuses the push leaves the Node unreached, with the run', async () => {
  answers.run = { body: { code: 'too_many_runs' }, status: 503 };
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
  answers.run = 'hang';
  answers.withdraw = 'hang';
  const result = await applyPlan(context(50), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'no-answer', outcome: 'unanswered' },
  });
  expect(behind()).toMatchObject({ reason: 'unreached' });
});

test('a Node with no Agent connection open for calls gets a push that never reached it: the run is refused and the Node unreached', async () => {
  open = false;
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'agent-refused', refusal: expect.stringContaining('not open for calls') },
  });
  expect(calls).toEqual([]);
  const [run] = runStore(database).list(nodeA);
  expect(run?.outcome).toBe('refused');
  expect(run?.operations.map(({ status }) => status)).toEqual(['skipped']);
  expect(behind()).toMatchObject({ reason: 'unreached', run: run?.run });
});

test('a push with a sudo password to a Node with no Agent connection open for calls never reached it: the run is refused and the Node unreached', async () => {
  open = false;
  const password = 'example-password';
  const result = await applyPlan(
    context(),
    { ...planOf([operation('files.file:a')]), sudo: true },
    password,
  );
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { kind: 'agent-refused', refusal: expect.stringContaining('not open for calls') },
  });
  expect(calls).toEqual([]);
  const [run] = runStore(database).list(nodeA);
  expect(run?.outcome).toBe('refused');
  expect(behind()).toMatchObject({ reason: 'unreached', run: run?.run });
  expect(JSON.stringify([result, run, behind()])).not.toContain(password);
});

test('a Node whose Agent connection names another version gets no push, and is behind for its version', async () => {
  connectionVersion = '0.3.9';
  const result = await applyPlan(context(), planOf([operation('files.file:a')]));
  expect(result).toMatchObject({
    behind: true,
    kind: 'not-pushed',
    refusal: { agentVersion: '0.3.9', kind: 'not-at-hub-version' },
  });
  expect(calls).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
  expect(behind()).toMatchObject({ reason: 'not-at-hub-version' });
});

test('an apply records only transitions in the holds of a current plan, never its inputs or description', async () => {
  const first = {
    ...heldOp,
    description: 'do not copy this description',
    needsSudo: 'declared' as const,
  };
  const c = context();
  const held = planOf([], [first]);
  await applyPlan(c, held);
  await applyPlan(c, held);
  const changed: HeldOperation = {
    ...heldOp,
    reason: { kind: 'requires-held', operation: 'TOKEN=plaintext' },
  };
  await applyPlan(c, planOf([], [changed]));
  await applyPlan(c, { ...planOf([]), basis: { log: reporter.log, sequence: 900 } });
  expect(readActivity(database, nodeA)).toHaveLength(2);
  await applyPlan(c, { ...planOf([]), plannedAt: at(11) });
  await applyPlan(c, { ...planOf([]), plannedAt: at(12) });
  expect(calls).toEqual([]);
  const audit = readActivity(database, nodeA);
  expect(audit).toMatchObject([
    {
      event: 'held',
      occurredAt: held.plannedAt,
      reason: 'needs sudo (declared)',
      source: 'operator',
      subject: first.id,
    },
    { event: 'hold-changed', reason: expect.stringContaining('<redacted '), subject: first.id },
    { event: 'cleared', subject: first.id },
  ]);
  expect(JSON.stringify(audit)).not.toMatch(/description|plaintext/);
});

test('a different installed version changes the evidence of an otherwise identical package hold', async () => {
  const held = { ...heldOp, id: 'packages.item:apt:tool', needsSudo: 'declared' as const };
  for (const version of ['18.1', '18.1', '18.2']) {
    reporter.report({
      observed: {
        packages: {
          data: {
            apt: {
              installed: true,
              interrupted: false,
              refreshedAt: null,
              rows: [
                {
                  architecture: 'amd64',
                  declared: true,
                  held: false,
                  installedByHandspike: true,
                  manager: 'apt',
                  name: 'tool',
                  reason: 'direct',
                  versions: [version],
                },
              ],
            },
            installed: false,
            otherOwner: false,
            rows: [],
            writable: false,
          },
          provider: 'packages',
          status: 'captured',
        },
      },
    });
    // oxlint-disable-next-line eslint/no-await-in-loop -- each apply sees the next report.
    await applyPlan(context(), planOf([], [held]));
  }
  expect(readActivity(database, nodeA)).toMatchObject([
    { event: 'held', from: ['18.1'] },
    { event: 'hold-changed', from: ['18.2'] },
  ]);
});

// The change log: a pushed run records, with the run, each change it carries out.

const fileChange: PlanRow = {
  action: 'update',
  detail: 'base/files/a; replaces the current file (backed up)',
  item: '~/a',
  provider: 'files',
};
const packageChange: PlanRow = {
  action: 'install',
  detail: 'apt install tool',
  item: 'apt:tool',
  provider: 'packages',
};
const packageOperation: RunOperation = {
  ...operation('packages.item:apt:tool'),
  formula: 'packages.item',
};

// A plan sending the file and the package operations, each carrying out its change.
function changingPlan(): NodePlan {
  const plan = planOf([operation('files.file:~/a'), packageOperation]);
  const [file, pkg] = plan.run;
  return {
    ...plan,
    changes: [fileChange, packageChange],
    run: [
      { ...file!, changes: [fileChange] },
      { ...pkg!, changes: [packageChange] },
    ],
  };
}

test('a pushed run records each change it carries out, with the run, as a planned entry', async () => {
  const result = await applyPlan(context(), changingPlan());
  expect(result.kind).toBe('pushed');
  const [run] = runStore(database).list(nodeA);
  expect(run?.outcome).toBe('accepted');
  expect(readActivity(database, nodeA)).toMatchObject([
    {
      change: fileChange,
      event: 'planned',
      recordedAt: at(10),
      run: run?.run,
      source: 'operator',
      subject: 'files.file:~/a',
    },
    {
      change: packageChange,
      event: 'planned',
      run: run?.run,
      source: 'operator',
      subject: 'packages.item:apt:tool',
    },
  ]);
});

test('a change of a held operation, or one with no operation, gets no planned entry', async () => {
  const missing: PlanRow = {
    action: 'missing',
    detail: 'no remote',
    item: '~/b',
    provider: 'files',
  };
  const heldChange: PlanRow = { ...fileChange, item: 'held' };
  const plan = changingPlan();
  await applyPlan(context(), {
    ...plan,
    cannotApply: [missing],
    changes: [...plan.changes, missing, heldChange],
    held: [heldOp],
  });
  const planned = readActivity(database, nodeA).filter(({ event }) => event === 'planned');
  expect(planned.map(({ subject }) => subject)).toEqual([
    'files.file:~/a',
    'packages.item:apt:tool',
  ]);
});

test('a push that never reached the Agent keeps its changes, each followed by its skipped outcome', async () => {
  open = false;
  await applyPlan(context(), changingPlan());
  const [run] = runStore(database).list(nodeA);
  expect(run?.outcome).toBe('refused');
  expect(
    readActivity(database, nodeA).map(({ event, run: of, subject }) => [event, of, subject]),
  ).toEqual([
    ['planned', run?.run, 'files.file:~/a'],
    ['planned', run?.run, 'packages.item:apt:tool'],
    ['skipped', run?.run, 'files.file:~/a'],
    ['skipped', run?.run, 'packages.item:apt:tool'],
  ]);
});

test('a push the Hub finds not ready records no planned entry', async () => {
  connectionVersion = '0.3.9';
  await applyPlan(context(), changingPlan());
  expect(readActivity(database, nodeA)).toEqual([]);
});

test('a planned entry redacts its subject, item and detail as an operation detail is', async () => {
  // A handspike credential's shape, which redaction finds anywhere, and a secret-named assignment.
  const credential = `hs_agent_${'x'.repeat(43)}`;
  const id = `files.file:~/${credential}`;
  const change: PlanRow = {
    action: 'install',
    detail: 'password=plaintext',
    item: `~/${credential}`,
    provider: 'files',
  };
  const plan = planOf([operation(id)]);
  await applyPlan(context(), {
    ...plan,
    changes: [change],
    run: [{ ...plan.run[0]!, changes: [change] }],
  });
  const [entry] = readActivity(database, nodeA);
  expect(entry).toMatchObject({ event: 'planned', subject: expect.stringContaining('<redacted ') });
  expect(entry?.change?.item).toContain('<redacted ');
  expect(entry?.change?.detail).toContain('<redacted ');
  expect(JSON.stringify(entry)).not.toMatch(new RegExp(`plaintext|${credential}`, 'u'));
});

test('a synthetic value in a file, a key or a script command never reaches a planned entry', async () => {
  const value = 'quiet-harbor-lantern-0417';
  reporter.report({
    formulas: [
      { name: 'files.file', version: 4 },
      { name: 'settings.key', version: 3 },
      { name: 'scripts.step', version: 2 },
    ],
    version: hubVersion,
  });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/files/.profile': `export EXAMPLE=${value}\n`,
    'layers/base/keys.yaml': `theme: {path: ~/settings.toml, format: toml, key: [theme], hold: enforce, value: ${value}}\n`,
    'layers/base/scripts.yaml': `setup:\n  check: 'test "$(cat ~/.marker)" = ${value}'\n  apply: 'echo ${value} > ~/.marker'\n`,
  });
  const planned = await planNode({ checkout, database, now: () => at(5) }, nodeA, 'operator');
  if (planned.kind !== 'planned') {
    throw new Error(`no plan: ${JSON.stringify(planned)}`);
  }
  await applyPlan(context(), planned.plan);
  const audit = readActivity(database, nodeA).filter(({ event }) => event === 'planned');
  expect(new Set(audit.map(({ change }) => change?.provider))).toEqual(
    new Set(['files', 'keys', 'scripts']),
  );
  expect(JSON.stringify(audit)).not.toContain(value);
});

test('a repeat declared once plans and records each entry as its own steps', async () => {
  reporter.report({ formulas: [{ name: 'scripts.step', version: 2 }], version: hubVersion });
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/repeats.yaml': `marker:
  inputs: [file]
  steps:
    write:
      inputs: {FILE: {entry: file}}
      outputs: [path]
      check: 'printf %s "$FILE" > "$HANDSPIKE_OUTPUTS/path"; test -f "$FILE"'
      apply: 'touch "$FILE"'
    mode:
      inputs: {FILE: {step: write, output: path}}
      check: 'test -r "$FILE"'
      apply: 'chmod 0600 "$FILE"'
  entries:
    one: {file: /srv/one}
    two: {file: /srv/two}
`,
  });
  const planned = await planNode({ checkout, database, now: () => at(5) }, nodeA, 'operator');
  if (planned.kind !== 'planned') {
    throw new Error(`no plan: ${JSON.stringify(planned)}`);
  }
  const steps = [
    'scripts.step:marker.one.write',
    'scripts.step:marker.one.mode',
    'scripts.step:marker.two.write',
    'scripts.step:marker.two.mode',
  ];
  expect(planned.plan.run.map((each) => each.operation.id)).toEqual(steps);
  expect(planned.plan.changes.map(({ item }) => item)).toEqual([
    'marker.one.write',
    'marker.one.mode',
    'marker.two.write',
    'marker.two.mode',
  ]);
  await applyPlan(context(), planned.plan);
  const audit = readActivity(database, nodeA).filter(({ event }) => event === 'planned');
  expect(audit.map(({ subject }) => subject)).toEqual(steps);
});
