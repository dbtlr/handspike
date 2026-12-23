import { Database } from 'bun:sqlite';
import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunIdentity } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { newProcedureRunIdentity, procedureStore } from '../database/procedures.js';
import type { ProcedureRunIdentity } from '../database/procedures.js';
import { runStore } from '../database/runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { recordRelease } from '../procedures/part.js';
import { atRaisePoint } from './raise-points.fixture.js';
import type { RaisePoint } from './raise-points.fixture.js';
import { RestoreHoldError } from './state.js';
import { readTrustFile, trustFilePath } from './trust-file.js';

// Which copies of the Hub's database are held when they are restored: each that is older than work
// the Hub recorded for a Node, and no other.

const nodeA = nodeIdentitySchema.parse('node-a');
const digest = 'd'.repeat(64);

let folder = '';
let path = '';
let database: Database;
let reporter: ReturnType<typeof nodeReporter>;
let procedure: ProcedureRunIdentity;
let run: RunIdentity;

const step: RunOperation = {
  attended: false,
  barrier: false,
  formula: 'procedures.step',
  formulaVersion: 2,
  id: 'procedures.step:update.only.act',
  inputs: {},
  requires: [],
};

const start = (identity: ProcedureRunIdentity, name: string) =>
  procedureStore(database).record(
    {
      digest,
      from: undefined,
      identity,
      inputs: {},
      onFailure: 'stop',
      procedure: name,
      stages: [{ name: 'only', nodes: [{ node: nodeA, steps: [] }] }],
    },
    at(1),
  );
const push = (identity: RunIdentity, stage?: { run: ProcedureRunIdentity; stage: number }) =>
  runStore(database).recordPending(nodeA, identity, reporter.log, [step], at(1), false, [], stage);
const mark = (owed: readonly string[], node = nodeA) =>
  behindStore(database).mark(node, 'held', 'Held.', undefined, at(2), false, {
    owed,
    staged: [],
  });

// A Node behind for one operation, and a procedure whose stage is sent to it.
beforeEach(() => {
  folder = makeScratchDirectory('hub-restore');
  path = join(folder, 'hub.db');
  database = openDatabase(path);
  onTestFinished(() => database.close());
  pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA);
  reporter.report();
  procedure = newProcedureRunIdentity();
  run = newRunIdentity();
  start(procedure, 'update');
  procedureStore(database).advance(procedure, 0, 'running');
  push(run, { run: procedure, stage: 0 });
  mark(['files.file:~/a']);
});

/**
 * Copies the database, lets the Hub do `work`, restores the copy, and says whether it is held. With
 * `point`, another process makes the copy when the raise that `work` makes reaches it.
 */
function holds(work: () => unknown, point?: RaisePoint): boolean {
  const copy = join(folder, 'copy.db');
  const backUp = () => {
    const other = new Database(path);
    other.run('VACUUM INTO ?', [copy]);
    other.close();
  };
  if (point === undefined) {
    backUp();
  } else {
    atRaisePoint(database, point, backUp);
  }
  work();
  database.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  copyFileSync(copy, path);
  try {
    database = openDatabase(path);
    return false;
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreHoldError);
    return true;
  }
}

const listedStage = { entries: [], nodes: new Map(), procedure: 'update', stage: 'only' };

const adopted = { account: 'user', address: '192.0.2.10', port: 22 };
const route = {
  address: 'node-a.example.com',
  administrator: 'operator',
  agent_state: '~/state',
  host_keys: ['ssh-ed25519 AAAA'],
  managed_account: 'user',
  port: 22,
};

const store = () => procedureStore(database);
const count = () => readTrustFile(trustFilePath(path));

describe('a copy is held when it was made before', () => {
  test.each<[string, () => unknown]>([
    ['the start of a procedure', () => start(newProcedureRunIdentity(), 'another')],
    ['the end of a stage', () => store().advance(procedure, 0, 'completed')],
    ['the end of a procedure', () => store().complete(procedure, at(3))],
    ['the stop of a procedure', () => store().stop(procedure, 'It stopped.', at(3))],
    [
      'the start of a rollback',
      () => {
        const rollback = { attempt: procedure, digest, identity: newProcedureRunIdentity() };
        store().recordRollback({ ...rollback, stages: [] }, at(3));
      },
    ],
    [
      'the release of a stage',
      () => {
        const at0 = { run: procedure, stage: 0 };
        recordRelease({ database, now: () => at(3) }, at0, listedStage, []);
      },
    ],
    ['a push to a Node', () => push(newRunIdentity())],
    ['an apply that owes a Node more', () => mark(['files.file:~/a', 'files.file:~/b'])],
    [
      'a Node caught up',
      () => {
        reporter.report({
          extra: [
            { kind: 'run', payload: { event: 'accepted', operations: [step.id], run } },
            { kind: 'operation', payload: { operation: step.id, run, status: 'working' } },
            {
              kind: 'operation',
              payload: { detail: 'Done.', operation: step.id, run, status: 'completed' },
            },
            { kind: 'run', payload: { event: 'ended', run } },
          ],
        });
        expect(behindStore(database).clear(nodeA, at(9))).toBe('cleared');
      },
    ],
    ['a revocation', () => nodeCredentials(database).revoke(nodeA, at(3))],
    ['the approval of an access route', () => recordAccessRoute(database, nodeA, route)],
    ['the SSH route of an adoption', () => sshRoutes(database).record(nodeA, adopted, at(3))],
  ])('%s', (_name, work) => {
    expect(holds(work)).toBe(true);
  });

  test('a Node fell behind with nothing pushed to it', () => {
    const nodeB = nodeIdentitySchema.parse('node-b');
    pairForTest(database, nodeB, at(0));
    expect(holds(() => mark(['files.file:~/a'], nodeB))).toBe(true);
  });
});

describe.each<[string, () => unknown]>([
  ['a revocation', () => nodeCredentials(database).revoke(nodeA, at(3))],
  ['a pairing that replaces one', () => pairForTest(database, nodeA, at(3))],
  ['a push of a procedure', () => push(newRunIdentity(), { run: procedure, stage: 0 })],
])('a copy made while the Hub records %s', (_name, work) => {
  test.each<[RaisePoint, string, boolean]>([
    ['before the raise', 'is held', true],
    ['between the raise and its file write', 'is held', true],
    ['between the raise and the record', 'is held', true],
    ['between the record and its file write', 'opens', false],
  ])('%s %s', (point, _what, held) => {
    expect(holds(work, point)).toBe(held);
  });
});

test('an adoption by the route the Hub holds does not raise the count', () => {
  sshRoutes(database).record(nodeA, adopted, at(3));
  const before = count();
  sshRoutes(database).record(nodeA, adopted, at(4));
  expect(count()).toEqual(before);
});

test('an access route approved again does not raise the count', () => {
  recordAccessRoute(database, nodeA, route);
  const before = count();
  recordAccessRoute(database, nodeA, route);
  expect(count()).toEqual(before);
});

test('a copy with nothing newer behind it opens, and reports and repeated marks do not raise the count', () => {
  const before = count();
  expect(
    holds(() => {
      reporter.report();
      mark(['files.file:~/a']);
      mark([]);
      expect(behindStore(database).clear(nodeA, at(1))).toBe('kept');
      reporter.report({
        extra: [{ kind: 'run', payload: { event: 'accepted', operations: [step.id], run } }],
      });
    }),
  ).toBe(false);
  expect(count()).toEqual(before);
  expect(procedureStore(database).running()).toEqual([procedure]);
  expect(behindStore(database).get(nodeA)?.reason).toBe('held');
});
