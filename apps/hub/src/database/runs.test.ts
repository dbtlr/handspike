import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema, runIdentitySchema } from '@handspike/api/identity.js';
import type { LogIdentity, NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { entryDigest, reportSchema } from '@handspike/api/report.js';
import type { EntryKind, Report, ReportAnswer, ReportEntry } from '@handspike/api/report.js';
import type { EntryPosition, RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readActivity } from './activity.js';
import { behindStore } from './behind.js';
import { hubRunStore } from './hub-runs.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { reportRecorder } from './reports.js';
import type { RecordReport } from './reports.js';
import { runStore } from './runs.js';
import type { RunStore } from './runs.js';
import { nodeStateStore, stateShiftLog } from './stores.js';

// The run records: what the push and the withdrawal record from their answers, and
// what a report's `run` and `operation` entries fold into, on a real database.

let directory = '';
let database: Database;
let runs: RunStore;

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const logOne = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d' as LogIdentity;
const logTwo = '5e8a1b2c-3d4e-4f5a-8b6c-7d8e9f0a1b2c' as LogIdentity;

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 2, 12) + offsetMs).toISOString();

// The Hub's clock in these tests, which a test moves.
let hubTime = t(0);

// The recorder a serving Hub makes at its start, which `startHub` makes again.
let record: RecordReport;
const startHub = () => {
  record = reportRecorder(database, () => hubTime);
};

// An Agent's state-shift log: entries chained from the first, as the Agent appends them.
class AgentLog {
  readonly entries: ReportEntry[] = [];
  readonly log: LogIdentity;
  readonly node: NodeIdentity;

  constructor(log: LogIdentity, node: NodeIdentity = nodeA) {
    this.log = log;
    this.node = node;
  }

  append(kind: EntryKind, payload: JsonValue, occurredAt = t(-1000)): ReportEntry {
    const body = { kind, occurredAt, payload, sequence: this.entries.length + 1 };
    const entry = { ...body, digest: entryDigest(this.entries.at(-1)?.digest, body) };
    this.entries.push(entry);
    return entry;
  }

  // A report of the entries after `from` held entries, as the Agent sends it.
  report(from = 0, to = this.entries.length): Report {
    const after = this.entries[from - 1];
    return reportSchema.parse({
      after: after === undefined ? undefined : { digest: after.digest, sequence: after.sequence },
      completedAttempts: [],
      entries: this.entries.slice(from, to),
      formulas: [],
      instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
      intervalSeconds: 900,
      log: { createdAt: t(-60_000), identity: this.log, origin: { kind: 'first-start' } },
      versions: { agent: '0.1.0' },
    });
  }

  // Sends the entries the Hub does not hold yet, the first `from` excluded.
  send(from: number): ReportAnswer {
    return record(this.node, this.report(from));
  }

  place(entry: ReportEntry): EntryPosition {
    return { digest: entry.digest, log: this.log, sequence: entry.sequence };
  }
}

const operation = (id: string, requires: string[] = []): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'brew.formula',
  formulaVersion: 1,
  id,
  inputs: { name: id },
  requires,
});

const operations = [operation('brew:a'), operation('brew:b', ['brew:a']), operation('brew:c')];

const accepted = (run: RunIdentity) => ({
  event: 'accepted',
  operations: operations.map((each) => each.id),
  run,
});
const working = (run: RunIdentity, id: string) => ({ operation: id, run, status: 'working' });
const ended = (run: RunIdentity, id: string, status: string, detail = `${id} ${status}`) => ({
  detail,
  operation: id,
  run,
  status,
});

let agent: AgentLog;

beforeEach(() => {
  directory = makeScratchDirectory('hub-runs');
  database = openDatabase(join(directory, 'hub.db'));
  runs = runStore(database);
  hubTime = t(0);
  pairForTest(database, nodeA, t(0));
  pairForTest(database, nodeB, t(0));
  agent = new AgentLog(logOne);
  startHub();
  // The Hub hears each Node's log before it pushes it anything.
  agent.send(0);
  new AgentLog(logOne, nodeB).send(0);
});

afterEach(() => {
  database.close();
});

// Records a run pushed to node-a under its log, pending.
function pushed(log: LogIdentity = logOne, node: NodeIdentity = nodeA): RunIdentity {
  const run = newRunIdentity();
  runs.recordPending(node, run, log, operations, hubTime);
  return run;
}

const statuses = (run: RunIdentity) =>
  runs.get(run)?.operations.map((each) => [each.id, each.status]);

const conflict = { code: 'log_conflict' };

test('a pushed run is recorded with every operation pending, and no inputs', () => {
  hubTime = t(5);
  const run = pushed();
  const recorded = runs.get(run);
  expect(recorded).toMatchObject({
    accepted: undefined,
    endedAt: undefined,
    log: logOne,
    node: nodeA,
    outcome: 'pending',
    recordedAt: t(5),
    refusal: undefined,
    run,
    settledAt: undefined,
  });
  expect(recorded?.operations).toEqual(
    operations.map(({ inputs: _inputs, ...each }) => ({
      ...each,
      detail: undefined,
      neverRan: false,
      outcomeUnknown: false,
      status: 'pending',
      statusAt: t(5),
      statusOccurredAt: undefined,
    })),
  );
  expect(JSON.stringify(database.query('SELECT * FROM run_operation').all())).not.toContain('name');
  expect(runs.awaiting(nodeA)).toEqual([{ outcome: 'pending', run }]);
});

test('runs recorded at the same instant come back in the order they were recorded', () => {
  // The later run's identity sorts first, so only the order of recording can put it second.
  const first = runIdentitySchema.parse('f0000000-0000-4000-8000-000000000000');
  const second = runIdentitySchema.parse('00000000-0000-4000-8000-000000000000');
  runs.recordPending(nodeA, first, logOne, operations, hubTime);
  runs.recordPending(nodeA, second, logOne, operations, hubTime);
  expect(runs.list(nodeA).map((each) => each.run)).toEqual([first, second]);
  expect(runs.awaiting(nodeA).map((each) => each.run)).toEqual([first, second]);
});

test("a Node's latest runs come newest first, at most the limit, with how many operations ended each way", () => {
  const older = pushed();
  runs.recordRefused(older, 'too_many_runs', 'The Agent refused the run.', t(1));
  const other = pushed(logOne, nodeB);
  const newer = pushed();
  const acceptance = agent.append('run', accepted(newer));
  runs.recordAccepted(nodeA, newer, agent.place(acceptance), 'push', t(2));
  agent.append('operation', ended(newer, 'brew:a', 'completed'));
  agent.append('operation', ended(newer, 'brew:b', 'failed'));
  agent.send(0);
  expect(runs.latest(nodeA, 10)).toEqual([
    {
      counts: { completed: 1, failed: 1, other: 1, skipped: 0 },
      endedAt: undefined,
      outcome: 'accepted',
      recordedAt: hubTime,
      run: newer,
    },
    {
      counts: { completed: 0, failed: 0, other: 0, skipped: 3 },
      endedAt: undefined,
      outcome: 'refused',
      recordedAt: hubTime,
      run: older,
    },
  ]);
  expect(runs.latest(nodeA, 1).map((each) => each.run)).toEqual([newer]);
  expect(runs.latest(nodeB, 10).map((each) => each.run)).toEqual([other]);
});

test('a push answered accepted is accepted at the place named, and the place is kept', () => {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  hubTime = t(10);
  expect(runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', hubTime)).toBe(
    'recorded',
  );
  expect(runs.get(run)).toMatchObject({
    accepted: agent.place(acceptance),
    outcome: 'accepted',
    settledAt: t(10),
  });
  expect(runs.awaiting(nodeA)).toEqual([]);
  expect(database.query('SELECT log, sequence, digest, event FROM answered_place').all()).toEqual([
    { digest: acceptance.digest, event: 'accepted', log: logOne, sequence: 1 },
  ]);
});

test('a refused push skips every operation, naming why', () => {
  const run = pushed();
  runs.recordRefused(run, 'too_many_runs', 'The Agent refused the run with too_many_runs.', t(3));
  expect(runs.get(run)).toMatchObject({ outcome: 'refused', refusal: 'too_many_runs' });
  expect(runs.get(run)?.operations).toMatchObject(
    operations.map(() => ({
      detail: 'The Agent refused the run with too_many_runs.',
      status: 'skipped',
      statusAt: t(3),
    })),
  );
});

test('a push with no answer is unanswered, and holding a Node’s pending runs changes only that Node’s', () => {
  const first = pushed();
  runs.recordUnanswered(first, t(1));
  const second = pushed(logOne, nodeB);
  expect(runs.nodesWithPendingRun()).toEqual([nodeB]);
  expect(runs.holdPendingAsUnanswered(nodeA, t(2))).toBe(0);
  expect(runs.get(second)).toMatchObject({ outcome: 'pending', settledAt: undefined });
  expect(runs.holdPendingAsUnanswered(nodeB, t(3))).toBe(1);
  expect(runs.get(first)).toMatchObject({ outcome: 'unanswered', settledAt: t(1) });
  expect(runs.get(second)).toMatchObject({ outcome: 'unanswered', settledAt: t(3) });
  expect(runs.awaiting(nodeA)).toEqual([{ outcome: 'unanswered', run: first }]);
  expect(runs.nodesWithPendingRun()).toEqual([]);
});

test('a run is in progress while it is pending, unanswered, or accepted and not ended', () => {
  expect(runs.inProgress(nodeA)).toBeUndefined();
  const pending = pushed();
  expect(runs.inProgress(nodeA)).toEqual({ carriedBy: 'agent', run: pending });
  runs.recordUnanswered(pending, t(1));
  expect(runs.inProgress(nodeA)).toEqual({ carriedBy: 'agent', run: pending });
  expect(runs.inProgress(nodeB)).toBeUndefined();
  runs.holdPendingAsUnanswered(nodeA, t(2));
  const acceptance = agent.append('run', accepted(pending));
  runs.recordAccepted(nodeA, pending, agent.place(acceptance), 'withdrawal', t(3));
  expect(runs.get(pending)?.outcome).toBe('accepted');
  expect(runs.inProgress(nodeA)).toEqual({ carriedBy: 'agent', run: pending });
});

test('a run that ended, was refused, or was withdrawn is not in progress', () => {
  const refused = pushed();
  runs.recordRefused(refused, 'too_many_runs', 'refused', t(1));
  expect(runs.inProgress(nodeA)).toBeUndefined();
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', t(2));
  agent.append('operation', working(run, 'brew:a'));
  for (const id of ['brew:a', 'brew:b', 'brew:c']) {
    agent.append('operation', ended(run, id, 'completed'));
  }
  agent.append('run', { event: 'ended', run });
  agent.send(0);
  expect(runs.get(run)?.endedAt).toBeDefined();
  expect(runs.inProgress(nodeA)).toBeUndefined();
});

test('a run the Hub carries out itself is in progress until it ends', () => {
  const hubRuns = hubRunStore(database);
  const run = newRunIdentity();
  hubRuns.record(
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
    t(0),
  );
  expect(runs.inProgress(nodeA)).toEqual({ carriedBy: 'hub', run });
  hubRuns.working(run, 'one', t(1));
  hubRuns.decided(run, 'one', 'completed', 'done', t(2));
  hubRuns.end(run, t(3));
  expect(runs.inProgress(nodeA)).toBeUndefined();
});

test('an acceptance a report delivered first stands against a late push answer or timeout', () => {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  expect(agent.send(0)).toMatchObject({ outcome: 'recorded' });
  expect(runs.get(run)).toMatchObject({ accepted: agent.place(acceptance), outcome: 'accepted' });

  runs.recordUnanswered(run, t(5));
  runs.recordRefused(run, 'log_changed', 'refused', t(5));
  expect(runs.get(run)).toMatchObject({ accepted: agent.place(acceptance), outcome: 'accepted' });
  expect(runs.get(run)?.operations.every((each) => each.status === 'pending')).toBe(true);

  const elsewhere = { ...agent.place(acceptance), sequence: 7 };
  expect(runs.recordAccepted(nodeA, run, elsewhere, 'push', t(5))).toBe('kept-place-only');
  expect(runs.get(run)?.accepted).toEqual(agent.place(acceptance));
});

test('withdrawal answers settle only an unanswered run: accepted, withdrawn, or withdrawn by log_changed', () => {
  const settledRun = pushed();
  runs.recordUnanswered(settledRun, t(1));
  const acceptance = agent.append('run', accepted(settledRun));
  runs.recordAccepted(nodeA, settledRun, agent.place(acceptance), 'withdrawal', t(2));
  expect(runs.get(settledRun)).toMatchObject({ outcome: 'accepted' });

  const withdrawnRun = pushed();
  runs.recordUnanswered(withdrawnRun, t(1));
  const withdrawal = agent.append('run', { event: 'withdrawn', run: withdrawnRun });
  expect(runs.recordWithdrawn(nodeA, withdrawnRun, agent.place(withdrawal), t(3))).toBe('recorded');
  expect(runs.get(withdrawnRun)).toMatchObject({ outcome: 'withdrawn', settledAt: t(3) });
  expect(runs.get(withdrawnRun)?.operations).toMatchObject(
    operations.map(() => ({ detail: expect.stringContaining('withdrawn'), status: 'skipped' })),
  );

  const changedRun = pushed();
  runs.recordUnanswered(changedRun, t(1));
  runs.recordWithdrawn(nodeA, changedRun, undefined, t(4));
  expect(runs.get(changedRun)).toMatchObject({ outcome: 'withdrawn' });

  // An answer for a run no longer unanswered keeps only its place.
  expect(runs.recordWithdrawn(nodeA, settledRun, agent.place(withdrawal), t(5))).toBe(
    'kept-place-only',
  );
  expect(runs.get(settledRun)).toMatchObject({ outcome: 'accepted' });
  expect(
    database.query('SELECT sequence, event FROM answered_place ORDER BY sequence, event').all(),
  ).toEqual([
    { event: 'accepted', sequence: 1 },
    { event: 'withdrawn', sequence: 2 },
  ]);
});

test('a report folds each operation’s latest status and detail, with both times, and the end ends the run', () => {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', t(1));
  agent.append('operation', working(run, 'brew:a'), t(2));
  hubTime = t(10);
  expect(agent.send(0)).toMatchObject({ outcome: 'recorded' });
  expect(runs.get(run)?.operations[0]).toMatchObject({
    detail: undefined,
    status: 'working',
    statusAt: t(10),
    statusOccurredAt: t(2),
  });

  agent.append('operation', ended(run, 'brew:a', 'completed', 'installed a'), t(20));
  agent.append('operation', ended(run, 'brew:b', 'skipped', 'not needed'), t(21));
  agent.append('operation', working(run, 'brew:c'), t(22));
  agent.append('operation', ended(run, 'brew:c', 'failed', 'brew failed'), t(23));
  hubTime = t(30);
  agent.send(2);
  expect(runs.get(run)?.endedAt).toBeUndefined();
  expect(runs.get(run)?.operations).toMatchObject([
    { detail: 'installed a', status: 'completed', statusAt: t(30), statusOccurredAt: t(20) },
    { detail: 'not needed', status: 'skipped' },
    { detail: 'brew failed', outcomeUnknown: false, status: 'failed' },
  ]);

  agent.append('run', { event: 'ended', run });
  hubTime = t(40);
  agent.send(6);
  expect(runs.get(run)).toMatchObject({ endedAt: t(40), outcome: 'accepted' });
});

test('run and operation entries are history and leave Node state alone, while observed entries fold into it', () => {
  const run = pushed();
  agent.append('observed', { provider: 'git', status: 'absent' });
  agent.append('run', accepted(run));
  agent.append('operation', working(run, 'brew:a'));
  agent.send(0);
  expect(nodeStateStore(database).get(nodeA)).toMatchObject({
    sequence: 3,
    state: { git: { provider: 'git', status: 'absent' } },
  });
  expect(
    stateShiftLog(database)
      .list(nodeA)
      .map((each) => each.kind),
  ).toEqual(['observed', 'run', 'operation']);
});

test('an acceptance in a report makes a pending or an unanswered run accepted at that entry', () => {
  const pending = pushed();
  const unanswered = pushed();
  runs.recordUnanswered(unanswered, t(1));
  const first = agent.append('run', accepted(pending));
  const second = agent.append('run', accepted(unanswered));
  agent.send(0);
  expect(runs.get(pending)).toMatchObject({ accepted: agent.place(first), outcome: 'accepted' });
  expect(runs.get(unanswered)).toMatchObject({
    accepted: agent.place(second),
    outcome: 'accepted',
  });
});

test('an acceptance at the place the answer named is no fork', () => {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', t(1));
  expect(agent.send(0)).toMatchObject({ outcome: 'recorded' });
  expect(runs.get(run)).toMatchObject({ accepted: agent.place(acceptance), outcome: 'accepted' });
});

test.each([
  ['a run the Hub never pushed', () => newRunIdentity()],
  ['a run pushed to another Node', () => pushed(logOne, nodeB)],
  [
    'a refused run',
    () => {
      const run = pushed();
      runs.recordRefused(run, 'too_many_runs', 'refused', t(1));
      return run;
    },
  ],
  [
    'a withdrawn run',
    () => {
      const run = pushed();
      runs.recordUnanswered(run, t(1));
      runs.recordWithdrawn(nodeA, run, undefined, t(2));
      return run;
    },
  ],
  [
    'a run accepted at another place',
    () => {
      const run = pushed();
      runs.recordAccepted(
        nodeA,
        run,
        { digest: 'f'.repeat(64), log: logOne, sequence: 9 },
        'push',
        t(1),
      );
      return run;
    },
  ],
])('an acceptance of %s is a fork: 409, and nothing from it on is recorded', (_what, make) => {
  const run = make();
  const before = runs.get(run);
  agent.append('observed', { provider: 'git', status: 'absent' });
  agent.append('run', accepted(run));
  agent.append('operation', working(run, 'brew:a'));
  expect(agent.send(0)).toMatchObject({ ...conflict, last: { sequence: 1 } });
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(1);
  expect(runs.get(run)).toEqual(before);
});

test.each([
  ['never pushed', () => newRunIdentity()],
  [
    'refused',
    () => {
      const run = pushed();
      runs.recordRefused(run, 'log_changed', 'refused', t(1));
      return run;
    },
  ],
  [
    'withdrawn',
    () => {
      const run = pushed();
      runs.recordUnanswered(run, t(1));
      runs.recordWithdrawn(nodeA, run, undefined, t(2));
      return run;
    },
  ],
])('other entries of a run %s are history and change no run', (_what, make) => {
  const run = make();
  const before = runs.get(run);
  agent.append('operation', working(run, 'brew:a'));
  agent.append('operation', ended(run, 'brew:a', 'completed'));
  agent.append('run', { event: 'withdrawn', run });
  agent.append('run', { event: 'ended', run });
  expect(agent.send(0)).toMatchObject({ outcome: 'recorded' });
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(4);
  expect(runs.get(run)).toEqual(before);
});

test('a withdrawn entry makes an unanswered run withdrawn, as the withdrawal’s answer would', () => {
  const run = pushed();
  runs.recordUnanswered(run, t(1));
  agent.append('run', { event: 'withdrawn', run });
  hubTime = t(5);
  agent.send(0);
  expect(runs.get(run)).toMatchObject({ outcome: 'withdrawn', settledAt: t(5) });
  expect(statuses(run)).toEqual(operations.map((each) => [each.id, 'skipped']));
});

// A run accepted under node-a's log, with the Hub holding its acceptance.
function acceptedRun(): RunIdentity {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', hubTime);
  return run;
}

test('an interrupted failure whose working entry the Hub held before has its outcome unknown', () => {
  const run = acceptedRun();
  agent.append('operation', working(run, 'brew:a'));
  agent.send(0);
  agent.append('operation', {
    ...ended(run, 'brew:a', 'failed', 'the Agent stopped'),
    interrupted: true,
  });
  agent.send(2);
  expect(runs.get(run)?.operations[0]).toMatchObject({
    neverRan: false,
    outcomeUnknown: true,
    status: 'failed',
  });
});

test.each([
  ['never ran', 'recorded since the Hub started', false],
  ['has its outcome unknown', 'from before the Hub started', true],
])(
  'an interrupted failure whose working entry arrives in the same report %s, for a run %s',
  (_outcome, _when, restarted) => {
    const run = acceptedRun();
    if (restarted) {
      startHub();
    }
    // Every entry since the acceptance in one report, as after an outage.
    agent.append('operation', working(run, 'brew:c'));
    agent.append('operation', ended(run, 'brew:c', 'completed'));
    agent.append('operation', working(run, 'brew:a'));
    agent.append('operation', {
      ...ended(run, 'brew:a', 'failed', 'the Agent stopped'),
      interrupted: true,
    });
    agent.append('run', { event: 'ended', run });
    agent.send(0);
    expect(runs.get(run)?.operations).toMatchObject([
      { neverRan: !restarted, outcomeUnknown: restarted, status: 'failed' },
      {},
      { neverRan: false, outcomeUnknown: false, status: 'completed' },
    ]);
  },
);

test('an entry at a place an answer named, with another digest, is a fork', () => {
  const run = pushed();
  // The Agent accepted the run and answered, then was restored to before the acceptance and
  // logged something else there.
  const answered = new AgentLog(logOne);
  runs.recordAccepted(
    nodeA,
    run,
    answered.place(answered.append('run', accepted(run))),
    'push',
    t(1),
  );
  agent.append('observed', { provider: 'git', status: 'absent' });
  agent.append('operation', working(run, 'brew:a'));
  expect(agent.send(0)).toMatchObject(conflict);
  expect(stateShiftLog(database).list(nodeA)).toEqual([]);
  expect(runs.get(run)?.operations[0]?.status).toBe('pending');
});

test('an `after` at a place an answer named, with another digest, is a fork', () => {
  const run = pushed();
  const answered = new AgentLog(logOne);
  runs.recordAccepted(
    nodeA,
    run,
    answered.place(answered.append('run', accepted(run))),
    'push',
    t(1),
  );
  agent.append('observed', { provider: 'git', status: 'absent' });
  agent.append('observed', { provider: 'brew', status: 'absent' });
  // The Hub holds neither entry; the report claims it holds the first.
  expect(record(nodeA, agent.report(1))).toMatchObject(conflict);
});

test('when the Node’s log changes, an accepted run not ended is lost: working fails unknown, undecided skips', () => {
  const run = acceptedRun();
  agent.append('operation', working(run, 'brew:a'));
  agent.append('operation', ended(run, 'brew:a', 'completed'));
  agent.append('operation', working(run, 'brew:c'));
  agent.send(0);

  const endedRun = acceptedRun();
  agent.append('run', { event: 'ended', run: endedRun });
  agent.send(4);

  hubTime = t(60);
  new AgentLog(logTwo).send(0);
  expect(runs.get(run)).toMatchObject({ endedAt: t(60), outcome: 'lost', settledAt: t(60) });
  expect(runs.get(run)?.operations).toMatchObject([
    { status: 'completed' },
    { detail: expect.stringContaining('lost'), outcomeUnknown: false, status: 'skipped' },
    {
      detail: expect.stringContaining('lost'),
      outcomeUnknown: true,
      status: 'failed',
      statusAt: t(60),
      statusOccurredAt: undefined,
    },
  ]);
  expect(runs.get(endedRun)).toMatchObject({ outcome: 'accepted' });
});

test('an acceptance recorded under a log the Node already left is lost at once', () => {
  const run = pushed();
  const acceptance = agent.append('run', accepted(run));
  new AgentLog(logTwo).send(0);
  runs.recordAccepted(nodeA, run, agent.place(acceptance), 'push', t(5));
  expect(runs.get(run)).toMatchObject({
    accepted: agent.place(acceptance),
    endedAt: t(5),
    outcome: 'lost',
  });
  expect(statuses(run)).toEqual(operations.map((each) => [each.id, 'skipped']));
});

test('a push or a withdrawal answer whose place the Hub holds with other content loses the run at once', () => {
  const held = agent.append('observed', { provider: 'git', status: 'absent' });
  agent.send(0);
  const otherContent = { ...agent.place(held), digest: 'e'.repeat(64) };

  const run = pushed();
  expect(runs.recordAccepted(nodeA, run, otherContent, 'push', t(5))).toBe('recorded');
  expect(runs.get(run)).toMatchObject({ accepted: otherContent, endedAt: t(5), outcome: 'lost' });
  expect(runs.get(run)?.operations).toMatchObject(
    operations.map(() => ({ detail: expect.stringContaining('other content'), status: 'skipped' })),
  );

  const unanswered = pushed();
  runs.recordUnanswered(unanswered, t(1));
  expect(runs.recordAccepted(nodeA, unanswered, otherContent, 'withdrawal', t(6))).toBe('recorded');
  expect(runs.get(unanswered)).toMatchObject({
    accepted: otherContent,
    endedAt: t(6),
    outcome: 'lost',
  });
  expect(statuses(unanswered)).toEqual(operations.map((each) => [each.id, 'skipped']));

  // A later answer for a run no longer unanswered changes it no more.
  expect(runs.recordAccepted(nodeA, unanswered, otherContent, 'withdrawal', t(7))).toBe(
    'kept-place-only',
  );
  expect(runs.get(unanswered)).toMatchObject({ endedAt: t(6), outcome: 'lost' });
});

test('a report that sends again an entry the Hub holds, at a place an answer named with another digest, is a fork', () => {
  const held = agent.append('observed', { provider: 'git', status: 'absent' });
  agent.send(0);
  // The Hub learns, after it holds entry 1, of an acceptance there with other content.
  runs.recordAccepted(
    nodeA,
    pushed(),
    { ...agent.place(held), digest: 'e'.repeat(64) },
    'push',
    t(5),
  );
  agent.append('observed', { provider: 'brew', status: 'absent' });
  expect(agent.send(0)).toMatchObject({ ...conflict, last: { sequence: 1 } });
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(1);
});

test('the latest run end of a Node is its own, though another Node’s run ended later', () => {
  const own = pushed(logOne, nodeA);
  const other = pushed(logOne, nodeB);
  const place = (node: NodeIdentity, run: RunIdentity) =>
    runs.recordAccepted(
      node,
      run,
      { digest: 'e'.repeat(64), log: logOne, sequence: 900 },
      'push',
      t(3),
    );
  place(nodeA, own);
  place(nodeB, other);
  const end = database.query('UPDATE run SET ended_at = ? WHERE identity = ?');
  end.run(t(5), own);
  end.run(t(9), other);
  expect(runs.lastEnded(nodeA)).toMatchObject({ endedAt: t(5), run: own });
  expect(runs.lastEnded(nodeB)).toMatchObject({ endedAt: t(9), run: other });
});

test('the latest run end of a Node is its own, though a run the Hub carried out on another Node ended later', () => {
  const hubRuns = hubRunStore(database);
  const carriedOut = (node: NodeIdentity, endedAt: string) => {
    const run = newRunIdentity();
    hubRuns.record(
      node,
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
      t(0),
    );
    hubRuns.working(run, 'one', t(1));
    hubRuns.decided(run, 'one', 'completed', 'done', t(2));
    hubRuns.end(run, endedAt);
    return run;
  };
  const own = carriedOut(nodeA, t(5));
  carriedOut(nodeB, t(9));
  expect(runs.lastEnded(nodeA)).toMatchObject({ endedAt: t(5), run: own });
});

test('activity replays once per Node and log, independent of time, and cannot create a run', () => {
  const subject = 'packages.item:mise:node';
  const begin = {
    candidate: '22.2',
    event: 'started',
    from: ['22.1'],
    reason: 'approved upgrade',
    subject,
  };
  agent.append('activity', begin, t(-900));
  agent.append(
    'activity',
    { attempt: 1, event: 'completed', reason: 'verified', subject, to: ['22.2'] },
    t(-800),
  );
  agent.append('activity', begin, t(-900));
  agent.append(
    'activity',
    { attempt: 3, event: 'failed', reason: 'verification failed', subject },
    t(-900),
  );
  hubTime = t(900);
  agent.send(0);
  agent.send(0);
  database.close();
  database = openDatabase(join(directory, 'hub.db'));
  startHub();
  agent.send(0);
  expect(readActivity(database, nodeA)).toMatchObject([
    {
      attempt: 1,
      event: 'started',
      log: logOne,
      node: nodeA,
      occurredAt: t(-900),
      recordedAt: t(900),
      source: 'agent',
      subject,
    },
    { attempt: 1, event: 'completed', to: ['22.2'] },
    { attempt: 3, event: 'started' },
    { attempt: 3, event: 'failed', reason: 'verification failed' },
  ]);
  expect(readActivity(database, nodeB)).toEqual([]);
  expect(runStore(database).list(nodeA)).toEqual([]);
  expect(nodeStateStore(database).get(nodeA)?.state).toEqual({});
});

test('the audit takes pushed attempts from accepted statuses only and separates a failure, an interruption and a skip', () => {
  const run = pushed();
  agent.append('operation', working(newRunIdentity(), 'brew:a'));
  agent.append('run', accepted(run));
  agent.append('operation', working(run, 'brew:a'), t(-2200));
  agent.send(0);
  agent.append('operation', ended(run, 'brew:a', 'failed', 'verification failed\nTOKEN=plaintext'));
  agent.append('operation', ended(run, 'brew:b', 'skipped', 'requires brew:a'));
  agent.append('operation', working(run, 'brew:c'));
  agent.append('operation', { ...ended(run, 'brew:c', 'failed'), interrupted: true });
  agent.send(0);
  agent.send(0);
  const audit = readActivity(database, nodeA);
  expect(audit).toMatchObject([
    { event: 'working', occurredAt: t(-2200), run, source: 'operator', subject: 'brew:a' },
    { event: 'failed', reason: expect.stringContaining('verification failed') },
    { event: 'skipped', reason: 'requires brew:a', subject: 'brew:b' },
    { event: 'working', subject: 'brew:c' },
    { event: 'interrupted', reason: expect.stringContaining('never started') },
  ]);
  expect(JSON.stringify(audit)).not.toContain('plaintext');
});

test('a lost run interrupts work once and skips pending operations, as a refusal skips all', () => {
  const lost = pushed();
  agent.append('run', accepted(lost));
  agent.append('operation', working(lost, 'brew:a'));
  agent.send(0);
  hubTime = t(600);
  const replacement = new AgentLog(logTwo);
  replacement.send(0);
  replacement.send(0);
  const refused = pushed(logTwo);
  runs.recordRefused(refused, 'too_many_runs', 'No capacity.', t(900));
  const audit = readActivity(database, nodeA);
  expect(audit.filter((row) => row.run === lost)).toMatchObject([
    { event: 'working', subject: 'brew:a' },
    {
      event: 'interrupted',
      occurredAt: t(600),
      reason: expect.stringContaining('lost'),
      subject: 'brew:a',
    },
    { event: 'skipped', subject: 'brew:b' },
    { event: 'skipped', subject: 'brew:c' },
  ]);
  expect(audit.filter((row) => row.run === refused)).toHaveLength(3);
  expect(audit.at(-1)).toMatchObject({
    event: 'skipped',
    occurredAt: t(900),
    reason: 'No capacity.',
  });
});

test('a gap leaves a reported independent start interrupted, never completed by the new log', () => {
  const change = {
    event: 'started',
    reason: 'approved upgrade',
    subject: 'packages.item:apt:tool',
  };
  agent.append('activity', change);
  agent.send(0);
  const replacement = new AgentLog(logTwo);
  replacement.append('activity', change);
  replacement.append('activity', { ...change, attempt: 1, event: 'completed', reason: 'verified' });
  replacement.send(0);
  new AgentLog(logOne).send(0);
  new AgentLog(logTwo).send(0);
  expect(readActivity(database, nodeA)).toMatchObject([
    { attempt: 1, event: 'started', log: logOne },
    { attempt: 1, event: 'interrupted', log: logOne },
    { attempt: 1, event: 'started', log: logTwo },
    { attempt: 1, event: 'completed', log: logTwo },
  ]);
});

test('pushed package versions survive projection and an old operation with no versions still replays', () => {
  const run = newRunIdentity();
  const subject = 'packages.item:apt:tool';
  runs.recordPending(
    nodeA,
    run,
    logOne,
    [{ ...operation(subject), formula: 'packages.item' }, operation('other')],
    hubTime,
  );
  agent.append('run', { event: 'accepted', operations: [subject, 'other'], run });
  agent.append('operation', { ...working(run, subject), candidate: '18.2', from: ['18.1'] });
  agent.send(0);
  agent.append('operation', { ...ended(run, subject, 'completed'), to: ['18.2'] });
  agent.append('operation', working(run, 'other'));
  agent.send(0);
  const audit = readActivity(database, nodeA);
  expect(audit).toMatchObject([
    { candidate: '18.2', event: 'working', from: ['18.1'] },
    { event: 'completed', to: ['18.2'] },
    { event: 'working', subject: 'other' },
  ]);
  expect(audit.at(-1)).not.toHaveProperty('from');
});

test('job evidence survives gaps and replays once per Node, job, installation and scheduled time', () => {
  const started = {
    event: 'started',
    installation: 'first',
    name: 'backup',
    scheduledAt: t(0),
    startedAt: t(500),
  };
  agent.append('occurrence', started);
  agent.send(0);
  agent.send(0);
  const replacement = new AgentLog(logTwo);
  replacement.append('occurrence', started);
  replacement.append('occurrence', {
    ...started,
    event: 'failed',
    finishedAt: t(2000),
    signal: 15,
  });
  const missed = { event: 'missed', installation: 'first', name: 'backup', scheduledAt: t(60_000) };
  replacement.append('occurrence', missed);
  replacement.append('occurrence', { ...missed, scheduledAt: t(120_000) });
  replacement.append('occurrence', { ...missed, installation: 'second' });
  replacement.append('occurrence', { ...missed, event: 'overlap', name: 'sync' });
  replacement.send(0);
  replacement.send(0);
  expect(readActivity(database, nodeA)).toMatchObject([
    {
      event: 'started',
      log: logOne,
      occurrence: started,
      source: 'job',
      subject: 'jobs.schedule:backup',
    },
    {
      event: 'failed',
      log: logTwo,
      occurrence: { finishedAt: t(2000), signal: 15, startedAt: t(500) },
    },
    { event: 'missed', occurrence: missed },
    { event: 'missed', occurrence: { scheduledAt: t(120_000) } },
    { event: 'missed', occurrence: { installation: 'second' } },
    { event: 'overlap', subject: 'jobs.schedule:sync' },
  ]);
  const other = new AgentLog(logOne, nodeB);
  other.append('occurrence', started);
  other.send(0);
  expect(readActivity(database, nodeB)).toMatchObject([{ event: 'started', node: nodeB }]);
  expect(nodeStateStore(database).get(nodeA)?.state).toEqual({});
});

test('the changing entry holds its Node through replay, a restart and interruption', () => {
  const run = newRunIdentity();
  // An apply marks its Node before it records the run.
  behindStore(database).mark(nodeA, 'applying', 'Applying.', run, hubTime);
  runs.recordPending(
    nodeA,
    run,
    logOne,
    [{ ...operation('brew:a'), attended: true, barrier: true, network: 'agent' }],
    hubTime,
  );
  agent.append('run', { ...accepted(run), operations: ['brew:a'] });
  agent.append('operation', working(run, 'brew:a'));
  agent.append('run', { event: 'network', operation: 'brew:a', phase: 'changing', run });
  agent.send(0);
  expect(behindStore(database).get(nodeA)).toMatchObject({
    detail: expect.stringContaining('verify-network'),
    reason: 'held',
    run,
  });
  agent.send(0);
  database.close();
  database = openDatabase(join(directory, 'hub.db'));
  startHub();
  runs = runStore(database);
  agent.append('operation', { ...ended(run, 'brew:a', 'failed'), interrupted: true });
  agent.append('run', { event: 'ended', run });
  agent.send(0);
  expect(behindStore(database).get(nodeA)?.detail).toContain('Repair or revert');
  expect(runs.get(run)?.operations[0]?.network).toBe('agent');
  expect(
    readActivity(database, nodeA)
      .filter((row) => row.subject === 'network:recovery')
      .map((row) => row.event),
  ).toEqual(['held', 'hold-changed']);
  expect(behindStore(database).get(nodeB)).toBeUndefined();
});
