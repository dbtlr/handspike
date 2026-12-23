import type { Database } from 'bun:sqlite';

import {
  logIdentitySchema,
  nodeIdentitySchema,
  runIdentitySchema,
} from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { maxRunOperations, runPushSchema, runWithdrawSchema } from '@handspike/api/run.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { pairingOf } from '../database/pairing.js';
import { reportRecorder } from '../database/reports.js';
import { runStore } from '../database/runs.js';
import { failAfterRaisePoint } from '../store/raise-points.fixture.js';
import { readState } from '../store/state.js';
import { readTrustFile, trustFilePath } from '../store/trust-file.js';
import { runPusher } from './push.js';
import type { RunPusherSettings } from './push.js';
import { scriptedCalls } from './scripted-calls.js';
import type { SentCall } from './scripted-calls.js';

// Pushing a run and withdrawing one that got no answer, from a real database
// over scripted Agent connections standing in for the Node's.

const hubVersion = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const logOne = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
const logTwo = logIdentitySchema.parse('5e8a1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c');
const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 2, 12) + offsetMs).toISOString();

const operations: RunOperation[] = [
  {
    attended: false,
    barrier: false,
    formula: 'brew.formula',
    formulaVersion: 1,
    id: 'brew:a',
    inputs: { name: 'a' },
    requires: [],
  },
  {
    attended: true,
    barrier: false,
    formula: 'brew.formula',
    formulaVersion: 1,
    id: 'brew:b',
    inputs: { name: 'b' },
    requires: ['brew:a'],
  },
];

type Name = 'run' | 'withdraw' | 'status';
type Reply = { status: number; body: unknown };
// An answer, one built from the call's body, or none: the wait ends with no answer.
type Answer = Reply | ((body: unknown) => Reply) | 'hang';

let database: Database;
// What the scripted Agent answers to each call, in turn; the last answer repeats.
let answers: Partial<Record<Name, Answer[]>> = {};
// Whether the Node has a connection open for calls, and the version it names.
let open = true;
let connectionVersion: string | undefined = hubVersion;

const answerTo = (name: Name): Answer => {
  const queue = answers[name] ?? [];
  return (queue.length > 1 ? queue.shift() : queue[0]) ?? { body: {}, status: 404 };
};

let calls = scriptedCalls({ answer: () => ({ kind: 'not-reached', reason: '' }), version: '' });

function connections() {
  return scriptedCalls({
    agentVersion: () => (open ? connectionVersion : undefined),
    answer: ({ body, name }: SentCall) => {
      const answer = answerTo(name as Name);
      if (answer === 'hang') {
        return { kind: 'no-answer', reason: 'The Agent did not answer within 1000 ms.' };
      }
      const reply = typeof answer === 'function' ? answer(body) : answer;
      return { body: reply.body, kind: 'answer', status: reply.status };
    },
    open: () => open,
    version: hubVersion,
  });
}

// The Agent's report under `log`, naming `version`, which the Hub records.
function reportFrom(log: LogIdentity, version = hubVersion): void {
  reportRecorder(database, () => t(0))(
    nodeA,
    reportSchema.parse({
      completedAttempts: [],
      entries: [],
      formulas: [],
      instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
      intervalSeconds: 900,
      log: { createdAt: t(0), identity: log, origin: { kind: 'first-start' } },
      versions: { agent: version },
    }),
  );
}

beforeEach(() => {
  database = openDatabase(`${makeScratchDirectory('hub-push')}/hub.db`);
  answers = {};
  open = true;
  connectionVersion = hubVersion;
  calls = connections();
  pairForTest(database, nodeA, t(0));
  reportFrom(logOne);
});

afterEach(() => {
  database.close();
});

const pusher = (settings: Partial<RunPusherSettings> = {}) =>
  runPusher({
    calls,
    database,
    now: () => t(1000),
    sleep: async () => {},
    timeoutMs: 1000,
    version: hubVersion,
    withdrawDelayMs: 0,
    ...settings,
  });

const runs = () => runStore(database);
const sent = () => calls.sent;
const pushes = () => sent().filter((call) => call.name === 'run');
const withdrawals = () => sent().filter((call) => call.name === 'withdraw');
const place = { digest: 'c'.repeat(64), log: logOne, sequence: 3 };

// The Agent's acceptance of the run it was sent, at `place`.
const accept =
  (status: number) =>
  (body: unknown): Reply => ({
    body: { entry: place, outcome: 'accepted', run: (body as { run: string }).run },
    status,
  });

// The run of the last push the stand-in Agent received.
function lastPushedRun(): string {
  return runPushSchema.parse(pushes().at(-1)?.body).run;
}

test('a push whose record the Hub could not finish sends nothing, never keeps the Node busy, and can be made again', async () => {
  answers.run = [accept(202)];
  failAfterRaisePoint(database, 'between the record and its file write');
  await expect(pusher().pushRun(nodeA, operations)).rejects.toThrow('EACCES');
  expect(sent()).toEqual([]);
  expect(runs().list(nodeA)).toMatchObject([
    { operations: [{ status: 'skipped' }, { status: 'skipped' }], outcome: 'refused' },
  ]);
  expect(runs().inProgress(nodeA)).toBeUndefined();

  const again = await pusher().pushRun(nodeA, operations);
  expect(again).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(pushes()).toHaveLength(1);
});

test('a push leaves only once the database and the trust file hold the final count', async () => {
  const before = readState(database)!.count;
  let seen: unknown;
  answers.run = [
    (body) => {
      seen = [readState(database), readTrustFile(trustFilePath(database.filename))];
      return accept(202)(body);
    },
  ];
  await pusher().pushRun(nodeA, operations);
  expect(seen).toMatchObject([{ count: before + 2 }, { count: before + 2 }]);
  expect(readState(database)?.count).toBe(before + 2);
});

test('a push is the run call on the Node’s connection, names the Node’s current log, and is recorded accepted', async () => {
  answers.run = [accept(202)];

  const result = await pusher().pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(pushes()).toHaveLength(1);
  const [call] = pushes();
  expect(call).toMatchObject({ closeOnNoAnswer: true, node: nodeA, timeoutMs: 1000 });
  const pushed = runPushSchema.parse(call?.body);
  expect(pushed).toMatchObject({ log: logOne, operations });
  expect(result.kind === 'pushed' ? result.run : undefined).toBe(pushed.run);
  expect(runs().get(pushed.run)).toMatchObject({
    accepted: place,
    log: logOne,
    outcome: 'accepted',
    recordedAt: t(1000),
  });
});

test.each([
  ['log_changed', 409],
  ['withdrawn', 409],
  ['too_many_runs', 503],
])(
  'a push refused with %s is recorded refused, each operation skipped naming it',
  async (code, status) => {
    answers.run = [{ body: { code }, status }];
    const result = await pusher().pushRun(nodeA, operations);
    expect(result).toMatchObject({ kind: 'pushed', outcome: 'refused' });
    const run = runs().get(runIdentitySchema.parse(lastPushedRun()));
    expect(run).toMatchObject({ outcome: 'refused', refusal: code });
    expect(run?.operations).toMatchObject(
      operations.map(() => ({ detail: expect.stringContaining(code), status: 'skipped' })),
    );
    expect(withdrawals()).toEqual([]);
  },
);

test('a push to a Node with no connection open for calls is refused, naming why, and never withdrawn', async () => {
  open = false;
  const result = await pusher().pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'refused' });
  expect(sent()).toEqual([]);
  const [run] = runs().list(nodeA);
  expect(run?.refusal).toContain('not open for calls');
  expect(run?.operations.map((each) => each.status)).toEqual(['skipped', 'skipped']);
  expect(run?.operations[0]?.detail).toContain('never reached the Agent');
});

test('a push with no answer is withdrawn at once, and a withdrawn answer makes the run withdrawn', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: {}, status: 500 }];
  const result = await pusher({ withdrawAttempts: 3 }).pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'unanswered' });
  expect(withdrawals()).toHaveLength(3);

  // The next push withdraws first, before anything else.
  const run = runIdentitySchema.parse(lastPushedRun());
  answers.withdraw = [
    {
      body: { entry: { ...place, sequence: 4 }, outcome: 'withdrawn', run },
      status: 200,
    },
  ];
  answers.run = [{ body: { code: 'too_many_runs' }, status: 503 }];
  await pusher().pushRun(nodeA, operations);
  expect(
    sent()
      .map((call) => call.name)
      .slice(-2),
  ).toEqual(['withdraw', 'run']);
  expect(runWithdrawSchema.parse(withdrawals().at(-1)?.body)).toEqual({ log: logOne, run });
  expect(runs().get(run)).toMatchObject({ outcome: 'withdrawn' });
  expect(
    runs()
      .get(run)
      ?.operations.map((each) => each.status),
  ).toEqual(['skipped', 'skipped']);
});

test('a withdrawal within the bound that finds the run accepted records it accepted', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: 'busy', status: 502 }, accept(200)];
  const result = await pusher({ withdrawAttempts: 3 }).pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(withdrawals()).toHaveLength(2);
  expect(pushes()).toHaveLength(1);
});

test('a run the first withdrawal settles waits for no backoff', async () => {
  answers.run = ['hang'];
  answers.withdraw = [accept(200)];
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  const result = await pusher({ sleep, withdrawAttempts: 3 }).pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(waits).toEqual([]);
});

test('a withdrawal answered log_changed makes the unanswered run withdrawn', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: { code: 'log_changed' }, status: 409 }];
  expect(await pusher().pushRun(nodeA, operations)).toMatchObject({ outcome: 'withdrawn' });
  // The Agent answered from its new log without searching the old one, so the detail says only
  // what is known, never that the Agent never accepted the run.
  const [run] = runs().list(nodeA);
  expect(run?.operations).toHaveLength(operations.length);
  for (const each of run?.operations ?? []) {
    expect(each.detail).toContain('log changed since the push');
    expect(each.detail).not.toContain('never accepted');
  }
});

test('a run settled while the Hub waits between withdrawals gets no further withdrawal', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: {}, status: 500 }];
  // A report delivers the run's acceptance while the Hub waits to withdraw it again.
  const sleep = async () => {
    const run = runIdentitySchema.parse(lastPushedRun());
    runs().recordAccepted(nodeA, run, place, 'withdrawal', t(5));
  };
  const result = await pusher({ sleep, withdrawAttempts: 3 }).pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(withdrawals()).toHaveLength(1);
});

test('the withdrawal names the log the Hub holds as current, which may follow the push’s', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: {}, status: 500 }];
  await pusher({ withdrawAttempts: 1 }).pushRun(nodeA, operations);
  reportFrom(logTwo);
  const run = runIdentitySchema.parse(lastPushedRun());
  answers.withdraw = [
    {
      body: { entry: { ...place, log: logTwo, sequence: 3 }, outcome: 'withdrawn', run },
      status: 200,
    },
  ];
  await pusher().withdrawUnanswered(nodeA);
  expect(runWithdrawSchema.parse(withdrawals().at(-1)?.body).log).toBe(logTwo);
  // The Agent searched only the later log, so the detail does not say it never accepted the run.
  for (const each of runs().get(run)?.operations ?? []) {
    expect(each.detail).toContain('log changed since the push');
    expect(each.detail).not.toContain('never accepted');
  }
});

test('while a withdrawal stays unanswered the Hub pushes nothing, and never pushes a run twice', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: {}, status: 500 }];
  await pusher({ withdrawAttempts: 2 }).pushRun(nodeA, operations);
  const [first] = runs().list(nodeA);
  const result = await pusher().pushRun(nodeA, operations);
  expect(result).toEqual({
    kind: 'not-pushed',
    reason: { kind: 'unanswered-run', run: first?.run },
  });
  expect(pushes()).toHaveLength(1);
  expect(runs().list(nodeA)).toHaveLength(1);
  expect(withdrawals()).toHaveLength(3);
});

test('a run left pending by a Hub that stopped mid-push is withdrawn before the next push', async () => {
  const store = runs();
  const left = runIdentitySchema.parse('9a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d');
  store.recordPending(nodeA, left, logOne, operations, t(0));
  // While it is pending, a push may still be on its way: nothing is withdrawn or pushed.
  expect(await pusher().pushRun(nodeA, operations)).toEqual({
    kind: 'not-pushed',
    reason: { kind: 'unanswered-run', run: left },
  });
  expect(sent()).toEqual([]);

  store.holdPendingAsUnanswered(nodeA, t(1));
  answers.withdraw = [
    { body: { entry: { ...place, sequence: 9 }, outcome: 'withdrawn', run: left }, status: 200 },
  ];
  answers.run = [{ body: { code: 'too_many_runs' }, status: 503 }];
  expect(await pusher().pushRun(nodeA, operations)).toMatchObject({ kind: 'pushed' });
  expect(sent().map((call) => call.name)).toEqual(['withdraw', 'run']);
  expect(store.get(left)?.outcome).toBe('withdrawn');
});

test('a Node revoked while the Hub withdraws a run gets no push after the withdrawal', async () => {
  answers.run = ['hang'];
  answers.withdraw = [{ body: {}, status: 500 }];
  await pusher({ withdrawAttempts: 1 }).pushRun(nodeA, operations);
  const [first] = runs().list(nodeA);
  const before = sent().length;

  answers.withdraw = [
    (body) => {
      nodeCredentials(database).revoke(nodeA, t(5));
      return {
        body: { entry: place, outcome: 'withdrawn', run: (body as { run: string }).run },
        status: 200,
      };
    },
  ];
  answers.run = [accept(202)];
  expect(await pusher().pushRun(nodeA, operations)).toEqual({
    kind: 'not-pushed',
    reason: { kind: 'not-paired' },
  });
  expect(
    sent()
      .slice(before)
      .map((call) => call.name),
  ).toEqual(['withdraw']);
  expect(
    runs()
      .list(nodeA)
      .map((each) => [each.run, each.outcome]),
  ).toEqual([[first?.run, 'withdrawn']]);
});

test('a Node revoked between two withdrawal attempts gets no further withdrawal, and its run is set aside', async () => {
  answers.run = ['hang'];
  answers.withdraw = [
    () => {
      nodeCredentials(database).revoke(nodeA, t(5));
      return { body: {}, status: 500 };
    },
    { body: {}, status: 500 },
  ];
  const result = await pusher({ withdrawAttempts: 3 }).pushRun(nodeA, operations);
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'withdrawn' });
  expect(withdrawals()).toHaveLength(1);
});

test('the Hub pushes nothing to a Node it never paired', async () => {
  const nodeZ = nodeIdentitySchema.parse('node-z');
  expect(await pusher().pushRun(nodeZ, operations)).toEqual({
    kind: 'not-pushed',
    reason: { kind: 'not-paired' },
  });
  expect(sent()).toEqual([]);
});

test.each([
  [
    'a revoked Node',
    () => {
      nodeCredentials(database).revoke(nodeA, t(5));
    },
    { kind: 'not-paired' },
  ],
  [
    'a Node whose Agent connection names another version, though its last report names the Hub’s',
    () => {
      connectionVersion = '0.3.9';
    },
    { agentVersion: '0.3.9', kind: 'not-at-hub-version' },
  ],
  [
    'a Node whose last report names another version',
    () => {
      reportFrom(logOne, '0.3.0');
    },
    { agentVersion: '0.3.0', kind: 'not-at-hub-version' },
  ],
])('the Hub pushes nothing and records nothing to %s', async (_what, arrange, reason) => {
  arrange();
  expect(await pusher().pushRun(nodeA, operations)).toEqual({ kind: 'not-pushed', reason });
  expect(sent()).toEqual([]);
  expect(runs().list(nodeA)).toEqual([]);
});

test('a Node that never reported is not at the Hub’s version', async () => {
  const nodeB = nodeIdentitySchema.parse('node-b');
  pairForTest(database, nodeB, t(0));
  expect(await pusher().pushRun(nodeB, operations)).toEqual({
    kind: 'not-pushed',
    reason: { agentVersion: undefined, kind: 'not-at-hub-version' },
  });
  expect(sent()).toEqual([]);
});

test.each([
  ['no operations', []],
  ['two operations with one identity', [operations[0], operations[0]]],
  [
    'more operations than a run holds',
    Array.from({ length: maxRunOperations + 1 }, (_, index) => ({
      ...operations[0],
      id: `brew:${index}`,
    })),
  ],
])('a run of %s is malformed, and nothing is recorded or pushed', async (_what, given) => {
  const result = await pusher().pushRun(nodeA, given as RunOperation[]);
  expect(result).toMatchObject({ kind: 'not-pushed', reason: { kind: 'malformed' } });
  expect(sent()).toEqual([]);
  expect(runs().list(nodeA)).toEqual([]);
});

test('onRecording runs once the push is ready, before the run is recorded, with the run it will record', async () => {
  answers.run = [{ body: { code: 'too_many_runs' }, status: 503 }];
  const seen: { run: RunIdentity; recorded: boolean }[] = [];
  const result = await pusher().pushRun(nodeA, operations, {
    onRecording: (run) => seen.push({ recorded: runs().get(run) !== undefined, run }),
  });
  if (result.kind !== 'pushed') {
    throw new Error('Nothing was pushed.');
  }
  expect(seen).toEqual([{ recorded: false, run: result.run }]);
  expect(runs().get(result.run)).toBeDefined();
});

test('onRecording is not called when nothing is pushed', async () => {
  runs().recordPending(
    nodeA,
    runIdentitySchema.parse('9a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'),
    logOne,
    operations,
    t(0),
  );
  const seen: string[] = [];
  const result = await pusher().pushRun(nodeA, operations, {
    onRecording: (run) => seen.push(run),
  });
  expect(result.kind).toBe('not-pushed');
  expect(seen).toEqual([]);
});

const agentStatus = (node: NodeIdentity, sudo: boolean, version = hubVersion): Reply => ({
  body: { instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e', node, program: 'agent', sudo, version },
  status: 200,
});

test('a push carrying a sudo password asks the status call first, and pushes once the Agent confirms sudo', async () => {
  answers.status = [agentStatus(nodeA, true)];
  answers.run = [accept(202)];
  const result = await pusher().pushRun(nodeA, operations, { sudoPassword: 'synthetic-sudo' });
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'accepted' });
  expect(sent().map(({ closeOnNoAnswer, name }) => ({ closeOnNoAnswer, name }))).toEqual([
    { closeOnNoAnswer: false, name: 'status' },
    { closeOnNoAnswer: true, name: 'run' },
  ]);
  expect(sent()[0]?.body).toBeUndefined();
  expect(runPushSchema.parse(pushes()[0]?.body).sudoPassword).toBe('synthetic-sudo');
});

test.each([
  ['an Agent without sudo', () => agentStatus(nodeA, false)],
  ['an Agent paired as another Node', () => agentStatus(nodeIdentitySchema.parse('node-b'), true)],
  ['an Agent at another version', () => agentStatus(nodeA, true, '0.3.9')],
  ['a refusal', () => ({ body: { code: 'not_found' }, status: 404 })],
  [
    'an Agent whose pairing was replaced during the status call',
    () => {
      pairForTest(database, nodeA, t(5));
      return agentStatus(nodeA, true);
    },
  ],
])('a push carrying a sudo password to %s pushes and records nothing', async (_what, status) => {
  answers.status = [() => status()];
  answers.run = [accept(202)];
  const result = await pusher().pushRun(nodeA, operations, { sudoPassword: 'synthetic-sudo' });
  expect(result).toMatchObject({ kind: 'not-pushed', reason: { kind: 'malformed' } });
  expect(pushes()).toEqual([]);
  expect(runs().list(nodeA)).toEqual([]);
});

test('a push carrying a sudo password to a Node with no connection open for calls never reached it: it sends nothing, and the run is refused', async () => {
  open = false;
  const result = await pusher().pushRun(nodeA, operations, { sudoPassword: 'synthetic-sudo' });
  expect(result).toMatchObject({ kind: 'pushed', outcome: 'refused' });
  expect(sent()).toEqual([]);
  const [run] = runs().list(nodeA);
  expect(run?.refusal).toContain('not open for calls');
  expect(JSON.stringify([result, run])).not.toContain('synthetic-sudo');
});

test('a push recorded under one pairing never goes to the Agent of the next', async () => {
  answers.run = [{ body: { code: 'too_many_runs' }, status: 503 }];
  const first = pairingOf(database, nodeA);
  await pusher().pushRun(nodeA, operations);
  // The connection takes only a call for the pairing it was opened with, and the call names it.
  expect(sent()).toMatchObject([{ name: 'run', pairing: first }]);
  pairForTest(database, nodeA, t(5));
  await pusher().pushRun(nodeA, operations);
  expect(sent().at(-1)).toMatchObject({ pairing: pairingOf(database, nodeA) });
  expect(pairingOf(database, nodeA)).not.toBe(first);
});

test('a pairing that ends just before the push is recorded leaves no run behind it', async () => {
  const result = await pusher().pushRun(nodeA, operations, {
    admit: () => {
      nodeCredentials(database).revoke(nodeA, t(5));
      return false;
    },
  });
  expect(result).toEqual({ kind: 'not-admitted' });
  expect(sent()).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
});
