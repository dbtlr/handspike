import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { migrate } from '@handspike/service/migrations.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { writeCheckout } from '../apply/fixture.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { migrations } from '../database/migrations.js';
import { pairingSummaries } from '../database/node-list.js';
import { openDatabase, PlainCredentialsRemainError } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';

// A Hub that kept its Hub credentials in plain form, taking the store.

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const at = '2026-12-01T12:00:00.000Z';

let folder = '';
let path = '';
const plain = { a: newCredential('hub'), b: newCredential('hub') };
const agentA = newCredential('agent');

// The database as the migration before the store left it: two paired Nodes, node-b revoked, each
// Hub credential in the `hub_credential` table.
beforeEach(() => {
  folder = makeScratchDirectory('hub-upgrade');
  path = join(folder, 'hub.db');
  const before = new Database(path, { create: true, strict: true });
  before.run('PRAGMA journal_mode = WAL');
  migrate(before, migrations.slice(0, 14));
  before.run('INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, NULL)', [nodeA, at]);
  before.run('INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, ?)', [
    nodeB,
    at,
    at,
  ]);
  before.run("INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, 'agent', ?)", [
    credentialHash(agentA),
    nodeA,
    at,
  ]);
  before.run('INSERT INTO hub_credential (node, credential, issued_at) VALUES (?, ?, ?)', [
    nodeA,
    plain.a,
    at,
  ]);
  before.run('PRAGMA wal_checkpoint(PASSIVE)');
  // One more, written after the checkpoint, so it sits in the log and not yet in the file.
  before.run('INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, NULL)', [
    'node-c',
    at,
  ]);
  before.run('INSERT INTO hub_credential (node, credential, issued_at) VALUES (?, ?, ?)', [
    'node-c',
    plain.b,
    at,
  ]);
  before.close();
});

const filesHolding = (text: string): string[] =>
  readdirSync(folder)
    .filter((name) => readFileSync(join(folder, name)).includes(text))
    .toSorted();

test('before the upgrade the database holds each Hub credential in plain form', () => {
  expect(filesHolding(plain.a)).toEqual(['hub.db']);
  expect(filesHolding(plain.b)).toEqual(['hub.db']);
});

test('after the upgrade only the backup made before it holds a plain Hub credential', () => {
  const database = openDatabase(path);
  try {
    expect(filesHolding(plain.a)).toEqual(['hub.db.pre-15']);
    expect(filesHolding(plain.b)).toEqual(['hub.db.pre-15']);
  } finally {
    database.close();
  }
  expect(filesHolding(plain.a)).toEqual(['hub.db.pre-15']);
});

test('a Node a bundle paired before the upgrade keeps no credential, and is to be paired again', () => {
  const database = openDatabase(path);
  try {
    const credentials = nodeCredentials(database);
    // Migration 16 ends every pairing a bundle made.
    expect(credentials.callerFor(credentialHash(agentA))).toBeUndefined();
    expect(hubCredentials(database).get(nodeA)).toBeUndefined();
    expect(credentials.pairingHashes(nodeA)).toBeUndefined();
    expect(pairingSummaries(database).get(nodeA)?.pairing).toBe('pair-again');
    expect(pairingSummaries(database).get(nodeB)?.pairing).toBe('revoked');
  } finally {
    database.close();
  }
});

test('pairing such a Node again gives it a Hub credential, kept only as ciphertext', () => {
  const database = openDatabase(path);
  try {
    pairForTest(database, nodeA, '2026-12-14T12:00:00.000Z');
    const credential = hubCredentials(database).get(nodeA) ?? '';
    expect(credential).toMatch(/^hs_hub_/u);
    expect(pairingSummaries(database).get(nodeA)?.pairing).toBe('paired');
    expect(filesHolding(credential)).toEqual([]);
  } finally {
    database.close();
  }
});

test('node list and serve each name the Nodes that must be paired again', async () => {
  const checkout = writeCheckout({ 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n' });
  const list = mockProcess({ argv: ['node', 'list', '--fleet', checkout, '--database', path] });
  expect(await hub.run({ process: list })).toBe(0);
  expect(list.stderr.text).toContain('node-a: declared, to pair again; no report; not behind');
  expect(JSON.parse(list.stdout.text)).toContainEqual({
    behind: false,
    declared: true,
    lastReportAt: null,
    networkHold: null,
    node: 'node-a',
    pendingRequest: false,
    state: 'pair-again',
    update: null,
  });

  const serve = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', path],
    programs: { openssl: async (call) => runOpenssl(call.args, call.input) },
  });
  const running = hub.run({ process: serve });
  try {
    await expect.poll(() => serve.stderr.text, { timeout: 4000 }).toContain('Listening on');
    expect(serve.stderr.text).toContain(
      'The Hub holds no Hub credential for node-a and node-c: paired by a pairing bundle or before the Hub kept its credentials in the store, or before the store was reset. The Hub pushes them no run until each is paired again with node approve or node adopt.',
    );
    expect(serve.stderr.text).not.toContain('node-b');
  } finally {
    serve.signals.raise('SIGTERM');
    await running;
  }
});

// A Hub that paired many Nodes and revoked most of them: its table of Hub credentials shrank, and
// SQLite left the pages it freed as they were, with credentials of Nodes that are still paired.
function shrunkenDatabase(): { path: string; credentials: string[] } {
  const big = join(makeScratchDirectory('hub-upgrade-shrunken'), 'hub.db');
  const before = new Database(big, { create: true, strict: true });
  before.run('PRAGMA journal_mode = WAL');
  migrate(before, migrations.slice(0, 14));
  const credentials: string[] = [];
  for (let index = 0; index < 300; index += 1) {
    before.run('INSERT INTO node (identity, paired_at, revoked_at) VALUES (?, ?, NULL)', [
      `node-${String(index)}`,
      at,
    ]);
  }
  for (let index = 0; index < 300; index += 1) {
    const credential = newCredential('hub');
    credentials.push(credential);
    before.run('INSERT INTO hub_credential (node, credential, issued_at) VALUES (?, ?, ?)', [
      `node-${String(index)}`,
      credential,
      at,
    ]);
  }
  before.run('PRAGMA wal_checkpoint(PASSIVE)');
  for (let index = 0; index < 280; index += 1) {
    before.run('DELETE FROM hub_credential WHERE node = ?', [`node-${String(index)}`]);
  }
  before.close();
  return { credentials, path: big };
}

// How many of `credentials` each file beside the database holds, leaving out the backup the
// upgrade makes, which holds them by design until each Node is paired again.
function plainCredentials(
  database: string,
  credentials: readonly string[],
): Record<string, number> {
  const found: Record<string, number> = {};
  for (const name of readdirSync(dirname(database))) {
    if (!name.endsWith('.pre-15')) {
      const bytes = readFileSync(join(dirname(database), name));
      const held = credentials.filter((credential) => bytes.includes(credential)).length;
      if (held > 0) {
        found[name] = held;
      }
    }
  }
  return found;
}

test('the upgrade leaves no plain Hub credential in pages the database had already freed', () => {
  const { credentials, path: big } = shrunkenDatabase();
  expect(plainCredentials(big, credentials)).not.toEqual({});
  const database = openDatabase(big);
  try {
    expect(plainCredentials(big, credentials)).toEqual({});
  } finally {
    database.close();
  }
  expect(plainCredentials(big, credentials)).toEqual({});
});

test('an upgrade that another reader stops from finishing refuses, and the next open finishes it', () => {
  const { credentials, path: big } = shrunkenDatabase();
  // Another program that reads the database and keeps its snapshot through the upgrade.
  const reader = new Database(big, { strict: true });
  reader.run('BEGIN');
  reader.query('SELECT count(*) FROM node').get();
  let message = '';
  try {
    openDatabase(big);
  } catch (error) {
    expect(error).toBeInstanceOf(PlainCredentialsRemainError);
    message = String(error);
  } finally {
    reader.run('ROLLBACK');
    reader.close();
  }
  expect(message).toContain('another process has the database open');
  for (const credential of credentials) {
    expect(message).not.toContain(credential);
  }
  const database = openDatabase(big);
  try {
    expect(plainCredentials(big, credentials)).toEqual({});
  } finally {
    database.close();
  }
}, 40000);

test('a database that owes no rebuild is not rebuilt again', () => {
  openDatabase(path).close();
  const database = openDatabase(path);
  try {
    expect(database.query('SELECT count(*) AS owed FROM owed_rebuild').get()).toEqual({ owed: 0 });
  } finally {
    database.close();
  }
});
