import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { authorizationHeader } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { applyPath, inventoryPath, planPath, reportPath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import type { TestPairing } from '../database/pairing-fixture.js';
import { reportRecorder } from '../database/reports.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import { hubApp } from '../http/app.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { requestHandlers } from './requests.js';

// A request whose pairing ends after the Hub let it in, while its body still arrives or its plan is
// still made: docs/pairing.md, "What a new pairing or a revocation sets aside".

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const now = () => at(100);

let folder = '';
let database: Database;
let old: TestPairing;
let sent: string[];
let pushedTo: string[];

beforeEach(() => {
  folder = makeScratchDirectory('hub-held-requests');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(() => database.close());
  old = pairForTest(database, nodeA, at(0));
  sent = [];
  pushedTo = [];
});

/** The Hub's application over the database, whose authentication calls `looked` before each look. */
function app(looked: () => void = () => {}) {
  const calls = scriptedCalls({
    answer: ({ name, node }) => {
      pushedTo.push(`${name} ${node}`);
      return { body: { code: 'too_many_runs' }, kind: 'answer', status: 503 };
    },
    version,
  });
  const authenticate = authenticateWith(nodeCredentials(database));
  return hubApp({
    authenticate: (credential, kind) => {
      looked();
      return authenticate(credential, kind);
    },
    readiness: () => undefined,
    recordInventory: inventoryRecorder(database, now),
    recordReport: reportRecorder(database, now),
    reportRecorded: (node) => sent.push(node),
    requests: requestHandlers({
      checkout: writeCheckout({
        'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
        'layers/base/files/.zshrc': 'export A=1\n',
      }),
      database,
      now,
      pushLocks: join(folder, 'push'),
      pusher: runPusher({ calls, database, now, sleep: async () => {}, version }),
      warn: () => {},
    }),
    version,
  });
}

/** Posts `body` and holds its last byte until `finish`, once the Hub has let the request in. */
async function heldPost(path: string, credential: string, kind: 'agent' | 'cli', body: string) {
  const letIn = Promise.withResolvers<void>();
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const bytes = new TextEncoder().encode(body);
  const answer = app(() => letIn.resolve()).request(path, {
    body: readable,
    headers: {
      Authorization: authorizationHeader(credential),
      'Content-Type': 'application/json',
      [versionHeader]: `${kind}/${version}`,
    },
    method: 'POST',
  });
  void writer.write(bytes.slice(0, -1));
  await letIn.promise;
  return {
    finish: async () => {
      await writer.write(bytes.slice(-1));
      await writer.close();
      return answer;
    },
  };
}

// The Node's own report, made in a database of its own.
function reportOf(name: string) {
  const elsewhere = openDatabase(join(makeScratchDirectory(`hub-held-${name}`), 'hub.db'));
  try {
    pairForTest(elsewhere, nodeA, at(0));
    return nodeReporter(elsewhere, nodeA).report().sent;
  } finally {
    elsewhere.close();
  }
}

const ends = [
  ['a replacement', () => void pairForTest(database, nodeA, at(50))],
  ['a revocation', () => void nodeCredentials(database).revoke(nodeA, at(50))],
] as const;

const everything = () =>
  ['run', 'node_behind', 'node_log', 'node_report', 'node_inventory'].map(
    (table) => database.query(`SELECT COUNT(*) AS rows FROM ${table}`).get() as { rows: number },
  );

test.each(ends)('a report held from before %s is refused and records nothing', async (_, end) => {
  const held = await heldPost(
    reportPath,
    old.agentCredential,
    'agent',
    JSON.stringify(reportOf('old')),
  );
  end();
  const before = everything();
  const answer = await held.finish();
  expect(answer.status).toBe(401);
  expect(await answer.json()).toEqual({ code: 'unauthenticated' });
  expect(everything()).toEqual(before);
  expect(nodeStateStore(database).get(nodeA)).toBeUndefined();
  await Bun.sleep(5);
  expect(sent).toEqual([]);
});

test.each(ends)('an apply held from before %s is refused and pushes nothing', async (_, end) => {
  const reporter = nodeReporter(database, nodeA, () => at(60));
  reporter.report();
  const held = await heldPost(applyPath, old.cliCredential, 'cli', '{ }');
  end();
  reporter.report();
  const before = everything();
  expect((await held.finish()).status).toBe(401);
  expect(everything()).toEqual(before);
  expect(pushedTo).toEqual([]);
});

test.each([
  ['plan', planPath, 'cli', '{ }'],
  ['inventory', inventoryPath, 'agent', '{"inventory":null,"sequence":1}'],
] as const)('a held %s is refused too', async (_name, path, kind, body) => {
  nodeReporter(database, nodeA).report();
  const credential = kind === 'cli' ? old.cliCredential : old.agentCredential;
  const held = await heldPost(path, credential, kind, body);
  pairForTest(database, nodeA, at(50));
  expect((await held.finish()).status).toBe(401);
});

test('an apply whose pairing ends while the Hub plans is refused, and leaves the Node owed nothing', async () => {
  nodeReporter(database, nodeA, () => at(60)).report();
  let looks = 0;
  const answer = await app(() => {
    looks += 1;
    // The look after the body has arrived is the last one that finds the pairing standing.
    if (looks === 3) {
      pairForTest(database, nodeA, at(50));
    }
  }).request(applyPath, {
    body: '{}',
    headers: {
      Authorization: authorizationHeader(old.cliCredential),
      'Content-Type': 'application/json',
      [versionHeader]: `cli/${version}`,
    },
    method: 'POST',
  });
  expect(answer.status).toBe(401);
  expect(looks).toBeGreaterThanOrEqual(3);
  expect(runStore(database).list(nodeA)).toEqual([]);
  expect(behindStore(database).get(nodeA)).toBeUndefined();
  expect(pushedTo).toEqual([]);
});

test('the recorder looks the credential up itself, in the transaction of the report', () => {
  const record = reportRecorder(database, () => at(100));
  const report = reportOf('late');
  const agent = nodeCredentials(database).pairingHashes(nodeA)!.agentCredentialSha256;
  pairForTest(database, nodeA, at(50));
  expect(record(nodeA, report, agent)).toEqual({ outcome: 'unpaired' });
  expect(nodeStateStore(database).get(nodeA)).toBeUndefined();
  const fresh = nodeCredentials(database).pairingHashes(nodeA)!.agentCredentialSha256;
  expect(record(nodeA, report, fresh)).toMatchObject({ outcome: 'recorded' });
});
