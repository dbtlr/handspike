import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { migrate } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { writeCheckout } from '../apply/fixture.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { migrations } from '../database/migrations.js';
import { pairingSummaries } from '../database/node-list.js';
import { openDatabase } from '../database/open.js';

// A Hub that kept its Hub credentials in plain form, taking the store (ADR-0052).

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

test('a Node paired before the upgrade keeps its Agent credential and has no Hub credential', () => {
  const database = openDatabase(path);
  try {
    const credentials = nodeCredentials(database);
    expect(credentials.callerFor(credentialHash(agentA))).toEqual({
      kind: 'agent',
      node: 'node-a',
    });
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
    nodeCredentials(database).pair(nodeA, '2026-12-14T12:00:00.000Z');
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
  expect(list.stderr.text).toContain(
    'node-a: declared, paired with no Hub credential and must be paired again; no report; not behind',
  );
  expect(JSON.parse(list.stdout.text)).toContainEqual({
    behind: false,
    declared: true,
    lastReportAt: null,
    node: 'node-a',
    pairing: 'pair-again',
  });

  const serve = mockProcess({ argv: ['serve', '--listen', '127.0.0.1:0', '--database', path] });
  const running = hub.run({ process: serve });
  try {
    await expect.poll(() => serve.stderr.text, { timeout: 4000 }).toContain('Listening on');
    expect(serve.stderr.text).toContain(
      'The Hub holds no Hub credential for node-a and node-c: paired before the Hub kept its credentials in the store, or before the store was reset. The Hub pushes them no run until each is paired again with node pair or node adopt.',
    );
    expect(serve.stderr.text).not.toContain('node-b');
  } finally {
    serve.signals.raise('SIGTERM');
    await running;
  }
});
