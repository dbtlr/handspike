import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { builtInFormulas } from '@handspike/engine/formulas/index.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Server } from 'bun';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { runPusher } from '../runs/push.js';
import { applyFinisher } from './finisher.js';
import { at, nodeACheckout, nodeReporter } from './fixture.js';
import { takePushLock } from './push-lock.js';

// The report path of the apply (ADR-0031): what the Hub does after it records a report from a
// Node that is behind, against a real database and a fake Agent on the loopback.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');

let database: Database;
let locks = '';
let server: Server<undefined> | undefined;
let pushes = 0;
let reporter: ReturnType<typeof nodeReporter>;
let warnings: string[] = [];
let clock = at(10);

beforeEach(() => {
  const directory = makeScratchDirectory('hub-finisher');
  database = openDatabase(join(directory, 'hub.db'));
  locks = join(directory, 'push');
  pushes = 0;
  warnings = [];
  clock = at(10);
  server = Bun.serve({
    fetch: async (request) => {
      const body = (await request.json()) as { run: string };
      pushes += 1;
      return Response.json(
        {
          entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
          outcome: 'accepted',
          run: body.run,
        },
        { status: 202 },
      );
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  nodeCredentials(database).pair(nodeA, at(0), `http://127.0.0.1:${server.port}`);
  reporter = nodeReporter(database, nodeA);
  // The Node's first report, so the Hub holds its log and its Agent's version.
  reporter.report({ version });
});

afterEach(async () => {
  await server?.stop(true);
  database.close();
});

const finisher = (checkout: string, formulas?: ReadonlyMap<string, Formula>) =>
  applyFinisher({
    checkout,
    database,
    now: () => clock,
    pushLocks: locks,
    pusher: runPusher({ database, now: () => clock, sleep: async () => {}, version }),
    version,
    warn: (message) => warnings.push(message),
    ...(formulas === undefined ? {} : { formulas }),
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

// A run of the Node that the Agent accepted and ended, with one operation in `status`.
function endedRun(status: 'completed' | 'failed'): RunIdentity {
  const run = newRunIdentity();
  const operation: RunOperation = {
    attended: false,
    barrier: false,
    formula: 'files.file',
    formulaVersion: 2,
    id: 'files.file:~/.zshrc',
    inputs: {},
    requires: [],
  };
  const runs = runStore(database);
  runs.recordPending(nodeA, run, reporter.log, [operation], at(2));
  runs.recordAccepted(
    nodeA,
    run,
    { digest: 'e'.repeat(64), log: reporter.log, sequence: 900 },
    'push',
    at(3),
  );
  database
    .query("UPDATE run_operation SET status = ?, detail = 'done', status_at = ? WHERE run = ?")
    .run(status, at(4), run);
  database.query('UPDATE run SET ended_at = ? WHERE identity = ?').run(at(4), run);
  return run;
}

const ended = (run: RunIdentity) => [{ kind: 'run' as const, payload: { event: 'ended', run } }];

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

test('a report while a run of the Node is working pushes nothing', async () => {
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
  const report = reportOf();
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()?.reason).toBe('unreached');
});

test('a report from an Agent not at the Hub’s version pushes nothing', async () => {
  markBehind();
  const report = reportOf({ version: '0.3.0' });
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
});

test('a report held by another pusher pushes nothing', async () => {
  markBehind();
  const report = reportOf();
  const lock = takePushLock(locks, nodeA);
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  lock?.release();
  expect(pushes).toBe(0);
});

test('two quick reports push once', async () => {
  markBehind();
  const first = reportOf();
  const second = reportOf();
  const one = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  await Promise.all([one.afterReport(nodeA, first), one.afterReport(nodeA, second)]);
  expect(pushes).toBe(1);
});

test('a report that ends a run with a failed operation marks the Node incomplete and pushes nothing', async () => {
  markBehind();
  const run = endedRun('failed');
  const report = reportOf({ extra: ended(run) });
  await finisher(nodeACheckout({ '.zshrc': 'a\n' })).afterReport(nodeA, report);
  expect(pushes).toBe(0);
  expect(behind()).toMatchObject({ reason: 'incomplete', run });
});

test('a report that ends a completed run clears the Node when nothing is left', async () => {
  behindStore(database).mark(nodeA, 'applying', 'Pushing.', undefined, at(1));
  const run = endedRun('completed');
  const report = reportOf({ extra: ended(run) });
  await finisher(nodeACheckout()).afterReport(nodeA, report);
  expect(behind()).toBeUndefined();
});

test('a failed operation is not pushed again at once, but at a later report', async () => {
  markBehind();
  const run = endedRun('failed');
  const f = finisher(nodeACheckout({ '.zshrc': 'a\n' }));
  await f.afterReport(nodeA, reportOf({ extra: ended(run) }));
  expect(pushes).toBe(0);
  // The report an Agent sends at once after its run's end is part of the end.
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(0);
  // The next scheduled check-in is half its interval or more later.
  clock = at(10 + 450_000);
  await f.afterReport(nodeA, reportOf());
  expect(pushes).toBe(1);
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
