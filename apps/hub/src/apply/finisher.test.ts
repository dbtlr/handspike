import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readActivity } from '../database/activity.js';
import { behindStore } from '../database/behind.js';
import { hubRunStore } from '../database/hub-runs.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type { ProcedureStageRef } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { allFormulas, observedFiles } from '../rollouts/fixture.js';
import { recordMissed } from '../rollouts/missed.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { applyPlan } from './apply.js';
import { applyFinisher } from './finisher.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from './fixture.js';
import { planNode } from './plan.js';
import { takePushLock } from './push-lock.js';

// The report path of the apply: what the Hub does after it records a report from a
// Node that is behind, against a real database and scripted Agent connections.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');

let database: Database;
let locks = '';
let pushes = 0;
let withdrawals = 0;
// Whether the fake Agent answers at all.
let answers = true;
// What the fake Agent answers a push with; a withdrawal waits for `gate`, then answers `withdrawal`.
let pushAnswer: 'accept' | 'refuse' = 'accept';
let withdrawal: 'accepted' | 'withdrawn' = 'withdrawn';
let gate: Promise<void> = Promise.resolve();
// Resolved when a withdrawal reaches the fake Agent.
let withdrawArrived = Promise.withResolvers<void>();
let reporter: ReturnType<typeof nodeReporter>;
let warnings: string[] = [];
let clock = at(10);

beforeEach(() => {
  const directory = makeScratchDirectory('hub-finisher');
  database = openDatabase(join(directory, 'hub.db'));
  locks = join(directory, 'push');
  pushes = 0;
  withdrawals = 0;
  answers = true;
  pushAnswer = 'accept';
  withdrawal = 'withdrawn';
  gate = Promise.resolve();
  withdrawArrived = Promise.withResolvers<void>();
  warnings = [];
  clock = at(10);
  pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA);
  // The Node's first report, so the Hub holds its log and its Agent's version.
  reporter.report({ version });
});

afterEach(() => {
  database.close();
});

// The scripted Agent connections: a withdrawal waits for `gate`, then answers `withdrawal`; a push
// is accepted or refused as `pushAnswer` says.
const connections = () =>
  scriptedCalls({
    answer: async ({ body, name }) => {
      if (!answers) {
        return { kind: 'no-answer', reason: 'timeout' };
      }
      const { run } = body as { run: string };
      if (name === 'withdraw') {
        withdrawals += 1;
        withdrawArrived.resolve();
        await gate;
        return {
          body: {
            entry: { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
            outcome: withdrawal,
            run,
          },
          kind: 'answer',
          status: 200,
        };
      }
      pushes += 1;
      if (pushAnswer === 'refuse') {
        return { body: { code: 'too_many_runs' }, kind: 'answer', status: 503 };
      }
      return {
        body: {
          entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
          outcome: 'accepted',
          run,
        },
        kind: 'answer',
        status: 202,
      };
    },
    version,
  });

const pusher = () =>
  runPusher({
    calls: connections(),
    database,
    now: () => clock,
    sleep: async () => {},
    version,
  });

/** An operator plans and applies, and the push does not reach the Agent. Gives why. */
async function operatorApplies(checkout: string) {
  const context = {
    checkout,
    database,
    now: () => clock,
    pushLocks: locks,
    pusher: pusher(),
    version,
  };
  const planned = await planNode(context, nodeA, 'operator');
  if (planned.kind === 'refused') {
    throw new Error(planned.refusal.kind);
  }
  const result = await applyPlan(context, planned.plan);
  return result.kind === 'not-pushed' ? result.refusal.kind : result.kind;
}

const finisher = (
  checkout: string,
  formulas?: ReadonlyMap<string, Formula>,
  more: Partial<Parameters<typeof applyFinisher>[0]> = {},
) =>
  applyFinisher({
    checkout,
    database,
    now: () => clock,
    pushLocks: locks,
    pusher: pusher(),
    version,
    warn: (message) => warnings.push(message),
    ...(formulas === undefined ? {} : { formulas }),
    ...more,
  });

const behind = () => behindStore(database).get(nodeA);
const markBehind = () =>
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(1));

// A report that finds the Node needing `.zshrc`, recorded, as the hub app would.
const reportOf = (shape: Parameters<typeof reporter.report>[0] = {}) =>
  reporter.report({ version, ...shape }).sent;

const sudoFiles: ReadonlyMap<string, Formula> = new Map(
  [...builtInFormulas].map(([name, formula]): [string, Formula] => [
    name,
    name === 'files.file' ? { ...formula, privilege: 'sudo' } : formula,
  ]),
);

const operation: RunOperation = {
  attended: false,
  barrier: false,
  formula: 'files.file',
  formulaVersion: 2,
  id: 'files.file:~/.zshrc',
  inputs: {},
  requires: [],
};

const script = { ...operation, formula: 'scripts.step', id: 'scripts.step:setup' };

// A run of the Node that the Agent accepted, and whose end the Hub recorded at `endedAt`, with its
// one operation in `status`.
function endedRun(
  status: 'completed' | 'failed' | 'skipped',
  endedAt = at(4),
  unknown = false,
  sent = operation,
  procedure?: ProcedureStageRef,
): RunIdentity {
  const run = newRunIdentity();
  const runs = runStore(database);
  runs.recordPending(nodeA, run, reporter.log, [sent], at(2), false, [], procedure);
  runs.recordAccepted(
    nodeA,
    run,
    { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
    'push',
    at(3),
  );
  database
    .query(
      "UPDATE run_operation SET status = ?, detail = 'done', outcome_unknown = ?, status_at = ? WHERE run = ?",
    )
    .run(status, unknown ? 1 : 0, endedAt, run);
  database.query('UPDATE run SET ended_at = ? WHERE identity = ?').run(endedAt, run);
  return run;
}

// Half the check-in interval the fixture's reports name, 900 seconds.
const halfInterval = 450_000;

test('a report from a Node that is not behind pushes nothing and records nothing', async () => {
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('a report from a Node that is behind and idle pushes the plan', async () => {
  markBehind();
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(1);
  expect(behind()?.reason).toBe('applying');
});

test('a plan with only attended operations marks the Node held and pushes nothing', async () => {
  markBehind();
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' }), sudoFiles).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()?.reason).toBe('held');
});

test('a Node that matches its configuration is cleared', async () => {
  markBehind();
  const report = reportOf();
  await finisher(nodeACheckout()).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('a report while a run of the Node is working pushes nothing and writes nothing', async () => {
  markBehind();
  const run = newRunIdentity();
  const runs = runStore(database);
  runs.recordPending(nodeA, run, reporter.log, [], at(2));
  runs.recordAccepted(
    nodeA,
    run,
    { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
    'push',
    at(3),
  );
  const before = behind();
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toEqual(before);
});

test('a pending run a dead pusher left is held as unanswered and withdrawn, then the plan is pushed', async () => {
  markBehind();
  const stale = newRunIdentity();
  runStore(database).recordPending(nodeA, stale, reporter.log, [operation], at(2));
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(withdrawals).toBe(1);
  expect(runStore(database).get(stale)?.outcome).toBe('withdrawn');
  expect(pushes).toBe(1);
});

test('a report from an Agent not at the Hub’s version pushes nothing and writes nothing', async () => {
  markBehind();
  const before = behind();
  const report = reportOf({ version: '0.3.0' });
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toEqual(before);
});

test('a report held by another pusher pushes nothing and writes nothing', async () => {
  markBehind();
  const before = behind();
  const report = reportOf();
  const lock = takePushLock(locks, nodeA);
  await finisher(nodeACheckout()).afterReport(nodeA, report);
  lock?.release();
  expect(pushes).toBe(0);
  expect(behind()).toEqual(before);
});

test('two quick reports push once', async () => {
  markBehind();
  const first = reportOf();
  const second = reportOf();
  const one = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  await Promise.all([one.afterReport(nodeA, first), one.afterReport(nodeA, second)]);
  expect(pushes).toBe(1);
});

test('two overlapping reports push once even when the Agent refuses the push', async () => {
  pushAnswer = 'refuse';
  markBehind();
  const first = reportOf();
  const second = reportOf();
  const one = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  const firstDone = one.afterReport(nodeA, first);
  await Promise.resolve();
  await Promise.all([firstDone, one.afterReport(nodeA, second)]);
  expect(pushes).toBe(1);
  expect(behind()?.reason).toBe('unreached');
});

test('after a run ends with a failed operation the Node is marked incomplete and nothing is pushed', async () => {
  markBehind();
  const run = endedRun('failed');
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
});

test('a run that ended with only a skipped operation leaves the Node incomplete', async () => {
  markBehind();
  const run = endedRun('skipped');
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
});

test('a failed run whose end leaves nothing to do clears the Node in the same report', async () => {
  behindStore(database).mark(nodeA, 'applying', 'Pushing.', undefined, at(1));
  endedRun('failed');
  await finisher(nodeACheckout()).afterReport(nodeA, reportOf());
  expect(behind()).toBeUndefined();
});

test('the wait holds after a run that completed every operation but left work', async () => {
  markBehind();
  endedRun('completed');
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()?.reason).toBe('incomplete');
  clock = at(4 + halfInterval);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('what a run left is pushed at the first report half the interval after the Hub recorded its end', async () => {
  markBehind();
  endedRun('failed');
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  clock = at(4 + halfInterval - 1);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  // A later mark does not move the wait: it counts from the run's end.
  expect(behind()?.recordedAt).toBe(clock);
  clock = at(4 + halfInterval);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('an apply that never reached the Agent after a run ended is finished at the next report, without the wait', async () => {
  endedRun('failed');
  // The operator applied after that run ended, and the push never reached the Agent.
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(5));
  clock = at(6);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('a run that ends after an apply never reached the Agent still starts the wait', async () => {
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(3));
  endedRun('failed');
  clock = at(6);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete' });
});

test('a run whose own push was marked as never answered starts the wait when it ends, even at the instant of the mark', async () => {
  // The Agent had taken the push, so the run that ended is what the Node is behind for.
  const run = endedRun('failed');
  behindStore(database).mark(nodeA, 'unreached', 'The push got no answer.', run, at(4));
  clock = at(6);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete' });
});

test('the end of a run the Hub carries out itself starts the wait too', async () => {
  markBehind();
  const run = newRunIdentity();
  const hubRuns = hubRunStore(database);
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
    at(2),
  );
  database
    .query(
      "UPDATE hub_run_operation SET status = 'completed', detail = 'done', status_at = ? WHERE run = ?",
    )
    .run(at(5), run);
  database.query('UPDATE hub_run SET ended_at = ? WHERE identity = ?').run(at(5), run);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
});

test('after a script that may still go on, no report pushes until an operator applies again', async () => {
  markBehind();
  const run = endedRun('failed', at(4), true, script);
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  clock = at(4 + 10 * halfInterval);
  await f.afterReport(nodeA, reportOf());
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({
    detail: `The outcome of scripts.step:setup in run ${run} is unknown, so the Hub pushes nothing by itself. Check the Node, then apply again.`,
    reason: 'incomplete',
    run,
  });
  // A rollout stage that the Node missed is no operator's apply.
  const stage = { procedure: 'update', stage: 'clients' };
  recordMissed(database, nodeA, stage, 'unreached', clock);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  // The operator applied since, and only that push never reached the Agent.
  const unanswered = newRunIdentity();
  behindStore(database).mark(nodeA, 'unreached', 'The Agent did not answer.', unanswered, clock);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('an apply after an unknown outcome that waited for the Agent’s update is delivered at a later report', async () => {
  endedRun('failed', at(4), true, script);
  reporter.report({ version: '0.3.9' });
  clock = at(5 + halfInterval);
  const checkout = nodeACheckout({ '.zshrc': 'a\n' });
  expect(await operatorApplies(checkout)).toBe('not-at-hub-version');
  await finisher(checkout).afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('an apply after an unknown outcome that waited for an unanswered push is delivered at a later report', async () => {
  endedRun('failed', at(4), true, script);
  clock = at(5 + halfInterval);
  const checkout = nodeACheckout({ '.zshrc': 'a\n' });
  answers = false;
  expect(await operatorApplies(checkout)).toBe('no-answer');
  expect(await operatorApplies(checkout)).toBe('unanswered-run');
  answers = true;
  pushes = 0;
  await finisher(checkout).afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('an apply refused before an unknown outcome does not release what the outcome holds', async () => {
  behindStore(database).mark(nodeA, 'not-at-hub-version', 'Behind.', undefined, at(3));
  endedRun('failed', at(4), true, script);
  clock = at(5 + halfInterval);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()?.detail).toContain('Check the Node, then apply again.');
});

// The Agent reports `.zshrc` as declared and keeps no check of it, so the plan only starts one.
const matchesUnchecked = { observed: observedFiles({ '~/.zshrc': 'a\n' }, {}) };

test('an apply that only starts checks ends what an unknown outcome holds', async () => {
  markBehind();
  endedRun('failed', at(4), true, script);
  const checkout = nodeACheckout({ '.zshrc': 'a\n' });
  clock = at(5 + halfInterval);
  await finisher(checkout).afterReport(nodeA, reportOf(matchesUnchecked));
  expect(pushes).toBe(0);
  expect(behind()?.detail).toContain('Check the Node, then apply again.');

  clock = at(6 + halfInterval);
  expect(await operatorApplies(checkout)).toBe('pushed');
  expect(behind()).toBeUndefined();

  // Once that run has ended, the Hub sends later work by itself again.
  database.query('UPDATE run SET ended_at = ? WHERE ended_at IS NULL').run(clock);
  clock = at(7 + 2 * halfInterval);
  recordMissed(database, nodeA, { procedure: 'update', stage: 'clients' }, 'unreached', clock);
  pushes = 0;
  await finisher(nodeACheckout({ '.zshrc': 'b\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('a Node with only checks left to start is not behind after its run, and is sent nothing by itself', async () => {
  markBehind();
  endedRun('completed', at(4));
  clock = at(5);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf(matchesUnchecked));
  expect(pushes).toBe(0);
  expect(behind()).toBeUndefined();
});

test('an apply that only starts checks and is not sent leaves in place what an unknown outcome holds', async () => {
  markBehind();
  endedRun('failed', at(4), true, script);
  const checkout = nodeACheckout({ '.zshrc': 'a\n' });
  clock = at(5 + halfInterval);
  await finisher(checkout).afterReport(nodeA, reportOf(matchesUnchecked));
  reporter.report({ version: '0.3.9' });
  clock = at(6 + halfInterval);
  expect(await operatorApplies(checkout)).toBe('not-at-hub-version');
  await finisher(checkout).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({
    detail: expect.stringContaining('Check the Node, then apply again.'),
    reason: 'incomplete',
  });
  clock = at(7 + halfInterval);
  expect(await operatorApplies(checkout)).toBe('pushed');
  expect(behind()).toBeUndefined();
});

// Whether the Hub by itself sends node-a the work of a last stage that the Node misses at `ms`.
async function catchesUpAt(ms: number): Promise<boolean> {
  clock = at(ms);
  recordMissed(database, nodeA, { procedure: 'update', stage: 'clients' }, 'unreached', clock);
  pushes = 0;
  await finisher(nodeACheckout({ '.zshrc': 'b\n' })).afterReport(nodeA, reportOf());
  return pushes === 1;
}

const needsRoot = () =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': 'setup: {elevation: root, check: exit 1, apply: exit 0}\n',
  });

test.each([
  ['nothing to send', 'nothing-to-do', () => nodeACheckout()],
  ['everything held', 'all-held', needsRoot],
])(
  'an operator’s apply that finds %s ends what an unknown outcome holds',
  async (_, outcome, checkout) => {
    endedRun('failed', at(4), true, script);
    clock = at(5 + halfInterval);
    reportOf({ formulas: allFormulas });
    expect(await operatorApplies(checkout())).toBe(outcome);
    expect(await catchesUpAt(6 + 2 * halfInterval)).toBe(true);
  },
);

test('a report that finds nothing owed does not end what an unknown outcome holds', async () => {
  markBehind();
  endedRun('failed', at(4), true, script);
  clock = at(5 + halfInterval);
  await finisher(nodeACheckout()).afterReport(nodeA, reportOf());
  expect(behind()).toBeUndefined();
  expect(await catchesUpAt(6 + 2 * halfInterval)).toBe(false);
});

/** A run or a rollback of `procedure` whose one stage, of steps or a rollout, works on node-a. */
function procedureStage(
  procedure: string,
  { kind = 'run', rollout = false }: { kind?: 'run' | 'rollback'; rollout?: boolean } = {},
): ProcedureStageRef {
  const store = procedureStore(database);
  const run = newProcedureRunIdentity();
  const digest = 'd'.repeat(64);
  if (kind === 'rollback') {
    const { attempt } = store.latest(procedure)!;
    const nodes = [{ downs: [], left: [], node: nodeA }];
    store.recordRollback(
      { attempt, digest, identity: run, stages: [{ name: 'only', nodes }] },
      at(1),
    );
    store.stop(run, 'It stopped.', at(5));
    return { run, stage: 0 };
  }
  const stage = { name: 'only', nodes: [{ node: nodeA, steps: [] }], rollout };
  store.record(
    {
      digest,
      from: undefined,
      identity: run,
      inputs: {},
      onFailure: 'stop',
      procedure,
      stages: [stage],
    },
    at(1),
  );
  store.stop(run, 'It stopped.', at(5));
  return { run, stage: 0 };
}

const step = { ...operation, formula: 'procedures.step', id: 'procedures.step:fix.only.act' };

test.each([
  ['steps', false],
  ['a rollout', true],
])(
  'a later procedure with a stage of %s does not end the unknown outcome of an apply',
  async (_, rollout) => {
    endedRun('failed', at(4), true, script);
    const sent = rollout ? operation : step;
    endedRun('completed', at(5), false, sent, procedureStage('ping', { rollout }));
    expect(await catchesUpAt(6 + 2 * halfInterval)).toBe(false);
    expect(behind()?.detail).toContain('The outcome of scripts.step:setup');
  },
);

test.each([
  ['a step', 'run', step, false],
  ['a step', 'rollback', step, false],
  ['a rollout part', 'run', script, true],
] as const)(
  'the unknown outcome of %s of a procedure ends with a later %s of it, and with no other procedure',
  async (_, kind, sent, rollout) => {
    endedRun('failed', at(4), true, sent, procedureStage('fix', { rollout }));
    endedRun('completed', at(5), false, step, procedureStage('ping'));
    expect(await catchesUpAt(6 + 2 * halfInterval)).toBe(false);
    endedRun('completed', at(6), false, step, procedureStage('fix', { kind }));
    expect(await catchesUpAt(7 + 4 * halfInterval)).toBe(true);
  },
);

test('an unknown outcome from before a new pairing holds until an operator applies under it', async () => {
  const run = newRunIdentity();
  const runs = runStore(database);
  runs.recordPending(nodeA, run, reporter.log, [script], at(2));
  const place = { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 };
  runs.recordAccepted(nodeA, run, place, 'push', at(3));
  database.query("UPDATE run_operation SET status = 'working' WHERE run = ?").run(run);
  // The same machine may still run the script, whose outcome the end of the pairing made unknown.
  clock = at(20);
  pairForTest(database, nodeA, clock);
  reporter = nodeReporter(database, nodeA, () => clock);
  reportOf();
  expect(await catchesUpAt(21 + 2 * halfInterval)).toBe(false);
  expect(behind()?.detail).toContain(`in run ${run} is unknown`);
  expect(await operatorApplies(nodeACheckout())).toBe('nothing-to-do');
  expect(await catchesUpAt(22 + 4 * halfInterval)).toBe(true);
});

test.each([
  ['a file', operation],
  ['the end of a file’s check', { ...operation, formula: 'files.retire', id: 'files.retire:~/a' }],
])('%s that an Agent restart cut off is finished at a later report', async (_, cutOff) => {
  markBehind();
  endedRun('failed', at(4), true, cutOff);
  clock = at(4 + 10 * halfInterval);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('the report that loses a run pushes nothing, and the wait applies', async () => {
  const run = newRunIdentity();
  const runs = runStore(database);
  behindStore(database).mark(nodeA, 'applying', 'Pushing.', run, at(1));
  runs.recordPending(nodeA, run, reporter.log, [operation], at(2));
  runs.recordAccepted(
    nodeA,
    run,
    { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
    'push',
    at(3),
  );
  database
    .query("UPDATE run_operation SET status = 'working', status_at = ? WHERE run = ?")
    .run(at(4), run);
  // The Node comes back on a new log, as after a restore: the run is lost when the Hub records it.
  reporter = nodeReporter(database, nodeA, () => clock);
  const report = reporter.report({ version }).sent;
  expect(runStore(database).get(run)?.outcome).toBe('lost');
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  await f.afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
  clock = at(10 + halfInterval);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

test('a run that ends while an earlier report waits on a withdrawal is not pushed again at once', async () => {
  markBehind();
  const opened = Promise.withResolvers<void>();
  gate = opened.promise;
  withdrawal = 'accepted';
  const runs = runStore(database);
  const run = newRunIdentity();
  runs.recordPending(nodeA, run, reporter.log, [operation], at(2));
  runs.recordUnanswered(run, at(3));
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  // The first report withdraws the unanswered run, and waits for the answer.
  const first = f.afterReport(nodeA, reportOf());
  await withdrawArrived.promise;
  expect(withdrawals).toBe(1);
  // Meanwhile a report tells the Hub the Agent accepted the run, and that it ended with its
  // operation failed.
  const place = { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 };
  runs.recordAccepted(nodeA, run, place, 'withdrawal', at(4));
  database
    .query(
      "UPDATE run_operation SET status = 'failed', detail = 'boom', status_at = ? WHERE run = ?",
    )
    .run(at(15), run);
  // The end is recorded after the first report was heard (at(10)): the wait must not ignore it.
  database.query('UPDATE run SET ended_at = ? WHERE identity = ?').run(at(15), run);
  await f.afterReport(nodeA, reportOf());
  opened.resolve();
  await first;
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
});

test('the report’s own entries never decide the wait: a replayed end, or another Node’s run', async () => {
  markBehind();
  const nodeB = nodeIdentitySchema.parse('node-b');
  pairForTest(database, nodeB, at(0));
  const otherReporter = nodeReporter(database, nodeB);
  otherReporter.report({ version });
  const runB = newRunIdentity();
  runStore(database).recordPending(nodeB, runB, otherReporter.log, [operation], at(2));
  const run = endedRun('failed');
  clock = at(4 + halfInterval);
  const endedEntries = (ended: RunIdentity) => [
    {
      digest: 'f'.repeat(64),
      kind: 'run' as const,
      occurredAt: clock,
      payload: { event: 'ended', run: ended },
      sequence: 10_000,
    },
  ];
  const report = reportOf();
  // Neither the replayed end of this Node's run nor the end of another Node's run starts a wait.
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, {
    ...report,
    entries: [...report.entries, ...endedEntries(run), ...endedEntries(runB)],
  });
  expect(pushes).toBe(1);
  expect(behind()?.run).not.toBe(runB);
});

test('a plan the Hub cannot make warns once for each reason', async () => {
  markBehind();
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  const other = finisher(join(makeScratchDirectory('hub-finisher-empty'), 'nowhere'));
  await other.afterReport(nodeA, reportOf());
  await other.afterReport(nodeA, reportOf());
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('node-a');
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
});

// A plan after which the Node reports again, a new state, so the plan is of the old one.
const late: typeof planNode = async (...args) => {
  const plan = await planNode(...args);
  reporter.report({
    observed: {
      files: { data: { files: [] }, provider: 'files', status: 'captured', summary: 's' },
    },
    version,
  });
  return plan;
};

// A plan that never settles.
const neverPlan: typeof planNode = () => Promise.withResolvers<never>().promise;

// A run the Hub carries out itself, with no operation, that has not ended.
const recordHubRun = (at_: string) =>
  hubRunStore(database).record(nodeA, newRunIdentity(), [], at_);

test('a run the Hub carries out itself, recorded while the plan is made, stops the push', async () => {
  markBehind();
  let calls = 0;
  // `now` is read when the report is heard, when the lock is settled, and when planning begins.
  const now = () => {
    calls += 1;
    if (calls === 3) {
      recordHubRun(at(11));
    }
    return clock;
  };
  await finisher(nodeACheckout({ '.zshrc': 'a\n' }), undefined, { now }).afterReport(
    nodeA,
    reportOf(),
  );
  expect(pushes).toBe(0);
});

test('a plan of an older state with nothing to do leaves the behind record alone', async () => {
  markBehind();
  const before = behind();
  await finisher(nodeACheckout(), undefined, { planNode: late }).afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toEqual(before);
});

test('the wait after a run ends is judged at the time the report was heard', async () => {
  markBehind();
  endedRun('failed');
  clock = at(4 + halfInterval - 1);
  let calls = 0;
  // Planning crosses the boundary: the clock reads half the interval after the end by then.
  const now = () => {
    calls += 1;
    if (calls === 3) {
      clock = at(4 + halfInterval);
    }
    return clock;
  };
  await finisher(nodeACheckout({ '.zshrc': 'a\n' }), undefined, { now }).afterReport(
    nodeA,
    reportOf(),
  );
  expect(pushes).toBe(0);
});

test('the behind record names the run that ended and what it left', async () => {
  markBehind();
  const run = endedRun('completed');
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, reportOf());
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
  expect(behind()?.detail).toContain(run);
  expect(behind()?.detail).toContain('changes remain');
});

test('a plan that never returns frees the Node’s lock, writes nothing, and warns once', async () => {
  markBehind();
  const before = behind();
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }), undefined, {
    planBoundMs: 20,
    planNode: neverPlan,
  });
  await f.afterReport(nodeA, reportOf());
  const lock = takePushLock(locks, nodeA);
  expect(lock).toBeDefined();
  lock?.release();
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  expect(behind()).toEqual(before);
  expect(warnings).toHaveLength(1);
});

test('a failure inside the finisher is a warning, and stop waits for work in flight', async () => {
  markBehind();
  // A bound that a busy machine cannot reach: `stop` returns because the work ended.
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }), undefined, { stopBoundMs: 60_000 });
  const working = f.afterReport(nodeA, reportOf());
  await f.stop();
  expect(pushes).toBe(1);
  await working;
  // A report handed in after the stop does nothing.
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
  const broken = applyFinisher({
    checkout: nodeACheckout(),
    database,
    now: () => 'not an instant',
    pushLocks: locks,
    pusher: runPusher({ calls: connections(), database, now: () => clock, version }),
    version,
    warn: (message) => warnings.push(message),
  });
  await expect(broken.afterReport(nodeA, reportOf())).resolves.toBeUndefined();
  expect(warnings.at(-1)).toContain('could not finish the apply for Node node-a');
});

test('stop gives up on work that never ends once its bound passes', async () => {
  markBehind();
  const release = Promise.withResolvers<void>();
  // A plan that waits for the test, so the timer and the push lock are released before the end.
  const slowPlan: typeof planNode = async (...args) => {
    await release.promise;
    return planNode(...args);
  };
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }), undefined, {
    planBoundMs: 60_000,
    planNode: slowPlan,
    stopBoundMs: 20,
  });
  const after = f.afterReport(nodeA, reportOf());
  // `stop` returns while the plan is still pending, and long before the test's own limit.
  const asked = performance.now();
  await f.stop();
  expect(performance.now() - asked).toBeLessThan(5000);
  expect(pushes).toBe(0);
  release.resolve();
  await after;
});

test('report catch-up clears an earlier hold once when the configuration no longer needs it', async () => {
  markBehind();
  const waiting = finisher(nodeACheckout({ '.zshrc': 'a\n' }), sudoFiles);
  await waiting.afterReport(nodeA, reportOf());
  await waiting.afterReport(nodeA, reportOf());
  clock = at(15);
  const settled = finisher(nodeACheckout());
  await settled.afterReport(nodeA, reportOf());
  await settled.afterReport(nodeA, reportOf());
  expect(readActivity(database, nodeA)).toMatchObject([
    { event: 'held', occurredAt: at(10) },
    { event: 'cleared', occurredAt: at(15) },
  ]);
  expect(pushes).toBe(0);
});

test('the first report after a run records new holds even during the wait to push again', async () => {
  markBehind();
  endedRun('failed');
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }), sudoFiles);
  await f.afterReport(nodeA, reportOf());
  await f.afterReport(nodeA, reportOf());
  expect(readActivity(database, nodeA).filter((row) => row.event === 'held')).toHaveLength(1);
  expect(pushes).toBe(0);
});

test('a catch-up run records the changes of the plan it made at the report', async () => {
  markBehind();
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  const [run] = runStore(database).list(nodeA);
  expect(readActivity(database, nodeA)).toMatchObject([
    {
      change: { action: 'install', item: '~/.zshrc', provider: 'files' },
      event: 'planned',
      run: run?.run,
      source: 'operator',
      subject: 'files.file:~/.zshrc',
    },
  ]);
});
