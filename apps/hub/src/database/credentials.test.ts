import type { Database } from 'bun:sqlite';
import { copyFileSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, parseCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { entryDigest, reportSchema } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { confirmRestore, RestoreHoldError } from '../store/state.js';
import { readTrustFile, trustFilePath } from '../store/trust-file.js';
import { nodeCredentials, UnknownNodeError } from './credentials.js';
import { hubCredentials } from './hub-credentials.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { reportRecorder } from './reports.js';
import { nodeStateStore } from './stores.js';

let directory = '';
let database: Database;

beforeEach(() => {
  directory = makeScratchDirectory('hub-credentials');
  database = openDatabase(join(directory, 'hub.db'));
});

afterEach(() => {
  database.close();
});

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 1, 12) + offsetMs).toISOString();

test('a pairing records the Agent and CLI credentials by hash, and keeps only the Hub credential whole', () => {
  const store = nodeCredentials(database);
  const issued = pairForTest(database, nodeA, t(0));
  expect(parseCredential(issued.agentCredential)).toBe('agent');
  expect(parseCredential(issued.cliCredential)).toBe('cli');

  const hubCredential = hubCredentials(database).get(nodeA);
  expect(hubCredential === undefined ? undefined : parseCredential(hubCredential)).toBe('hub');
  expect(issued.hubCredentialSha256).toBe(credentialHash(hubCredential ?? ''));

  expect(store.callerFor(credentialHash(issued.agentCredential))).toEqual({
    kind: 'agent',
    node: 'node-a',
  });
  expect(store.callerFor(credentialHash(issued.cliCredential))).toEqual({
    kind: 'cli',
    node: 'node-a',
  });
  expect(store.node(nodeA)).toEqual({
    agentOrigin: undefined,
    node: 'node-a',
    pairedAt: t(0),
    revokedAt: undefined,
  });
});

test('pairing records the Agent’s address, and pairing again replaces it, or clears it when none is given', () => {
  const store = nodeCredentials(database);
  pairForTest(database, nodeA, t(0), 'http://node-a.example.com:7421');
  expect(store.node(nodeA)?.agentOrigin).toBe('http://node-a.example.com:7421');
  pairForTest(database, nodeA, t(10), 'https://node-a.example.com');
  expect(store.node(nodeA)?.agentOrigin).toBe('https://node-a.example.com');
  pairForTest(database, nodeA, t(20));
  expect(store.node(nodeA)?.agentOrigin).toBeUndefined();
});

test('the Hub credential is no credential a caller of the Hub presents', () => {
  const store = nodeCredentials(database);
  const issued = pairForTest(database, nodeA, t(0));
  expect(store.callerFor(issued.hubCredentialSha256)).toBeUndefined();
});

test('an unknown hash has no caller', () => {
  const store = nodeCredentials(database);
  pairForTest(database, nodeA, t(0));
  expect(store.callerFor(credentialHash('anything'))).toBeUndefined();
});

test('pairing again replaces all three credentials', () => {
  const store = nodeCredentials(database);
  const first = pairForTest(database, nodeA, t(0));
  const firstHub = hubCredentials(database).get(nodeA);
  const second = pairForTest(database, nodeA, t(10));

  expect(store.callerFor(credentialHash(first.agentCredential))).toBeUndefined();
  expect(store.callerFor(credentialHash(first.cliCredential))).toBeUndefined();
  expect(store.callerFor(credentialHash(second.agentCredential))?.node).toBe('node-a');
  expect(store.callerFor(credentialHash(second.cliCredential))?.node).toBe('node-a');
  expect(hubCredentials(database).get(nodeA)).not.toBe(firstHub);
  expect(second.hubCredentialSha256).not.toBe(first.hubCredentialSha256);
  expect(store.node(nodeA)?.pairedAt).toBe(t(10));
});

test('pairing one Node leaves another Node’s credentials alone', () => {
  const store = nodeCredentials(database);
  const a = pairForTest(database, nodeA, t(0));
  pairForTest(database, nodeB, t(1));
  expect(store.callerFor(credentialHash(a.agentCredential))?.node).toBe('node-a');
  expect(hubCredentials(database).get(nodeA)).toBeDefined();
});

test('revoking ends all three credentials and keeps the Node’s recorded state', () => {
  const store = nodeCredentials(database);
  const log = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
  const entry = {
    kind: 'observed',
    occurredAt: t(0),
    payload: { provider: 'git', status: 'absent' },
    sequence: 1,
  } as const;
  reportRecorder(database, () => t(0))(
    nodeA,
    reportSchema.parse({
      completedAttempts: [],
      entries: [{ ...entry, digest: entryDigest(undefined, entry) }],
      formulas: [],
      instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
      intervalSeconds: 900,
      log: { createdAt: t(0), identity: log, origin: { kind: 'first-start' } },
      versions: { agent: '0.1.0' },
    }),
  );
  const issued = pairForTest(database, nodeA, t(0));
  const other = pairForTest(database, nodeB, t(0));

  expect(store.revoke(nodeA, t(20))).toBe('revoked');
  expect(store.callerFor(credentialHash(issued.agentCredential))).toBeUndefined();
  expect(store.callerFor(credentialHash(issued.cliCredential))).toBeUndefined();
  expect(hubCredentials(database).get(nodeA)).toBeUndefined();
  expect(store.node(nodeA)).toEqual({
    agentOrigin: undefined,
    node: 'node-a',
    pairedAt: t(0),
    revokedAt: t(20),
  });
  expect(nodeStateStore(database).get(nodeA)?.state).toEqual({ git: entry.payload });

  expect(store.callerFor(credentialHash(other.agentCredential))?.node).toBe('node-b');
});

test('revoking a revoked Node changes nothing', () => {
  const store = nodeCredentials(database);
  pairForTest(database, nodeA, t(0));
  store.revoke(nodeA, t(20));
  expect(store.revoke(nodeA, t(30))).toBe('already-revoked');
  expect(store.node(nodeA)?.revokedAt).toBe(t(20));
});

test('revoking a Node the Hub never paired throws and records nothing', () => {
  const store = nodeCredentials(database);
  expect(() => store.revoke(nodeA, t(0))).toThrow(UnknownNodeError);
  expect(store.node(nodeA)).toBeUndefined();
});

test('pairing a revoked Node pairs it again', () => {
  const store = nodeCredentials(database);
  pairForTest(database, nodeA, t(0));
  store.revoke(nodeA, t(10));
  const issued = pairForTest(database, nodeA, t(20));
  expect(store.node(nodeA)).toEqual({
    agentOrigin: undefined,
    node: 'node-a',
    pairedAt: t(20),
    revokedAt: undefined,
  });
  expect(store.callerFor(credentialHash(issued.agentCredential))?.kind).toBe('agent');
  expect(hubCredentials(database).get(nodeA)).toBeDefined();
});

test('a time not in toISOString form is refused', () => {
  const store = nodeCredentials(database);
  expect(() => pairForTest(database, nodeA, '2026-12-01T12:00:00Z')).toThrow(RangeError);
  expect(store.node(nodeA)).toBeUndefined();
});

test('the credential table refuses a malformed hash, another kind, or a second of one kind', () => {
  pairForTest(database, nodeA, t(0));
  const insert = (hash: string, kind: string) =>
    database.run('INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, ?, ?)', [
      hash,
      'node-a',
      kind,
      t(0),
    ]);
  expect(() => insert('A'.repeat(64), 'agent')).toThrow('CHECK');
  expect(() => insert('a'.repeat(63), 'agent')).toThrow('CHECK');
  expect(() => insert('a'.repeat(64), 'hub')).toThrow('CHECK');
  expect(() => insert('a'.repeat(64), 'agent')).toThrow('UNIQUE');
});

test('a credential names a Node the Hub has recorded', () => {
  expect(() =>
    database.run('INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, ?, ?)', [
      'a'.repeat(64),
      'node-z',
      'agent',
      t(0),
    ]),
  ).toThrow('FOREIGN KEY');
});

test("pairingHashes gives the hashes of a paired Node's Agent and Hub credentials, and none once revoked", () => {
  const credentials = nodeCredentials(database);
  const node = nodeIdentitySchema.parse('node-h');
  expect(credentials.pairingHashes(node)).toBeUndefined();
  const issued = pairForTest(database, node, t(0));
  expect(credentials.pairingHashes(node)).toEqual({
    agentCredentialSha256: credentialHash(issued.agentCredential),
    hubCredentialSha256: issued.hubCredentialSha256,
  });
  credentials.revoke(node, t(1));
  expect(credentials.pairingHashes(node)).toBeUndefined();
});

// The trust count and the restore hold (ADR-0052), through pairing and revocation.

const trustCount = (): number | undefined => {
  const file = readTrustFile(trustFilePath(join(directory, 'hub.db')));
  return file.kind === 'read' ? file.count : undefined;
};

test('each pairing and each revocation raises the trust count, and a revocation that changes nothing does not', () => {
  const store = nodeCredentials(database);
  expect(trustCount()).toBe(0);
  pairForTest(database, nodeA, t(0));
  expect(trustCount()).toBe(1);
  pairForTest(database, nodeA, t(1));
  expect(trustCount()).toBe(2);
  store.revoke(nodeA, t(2));
  expect(trustCount()).toBe(3);
  expect(store.revoke(nodeA, t(3))).toBe('already-revoked');
  expect(trustCount()).toBe(3);
});

test('the Hub credential is in the database, its log, and a backup only as ciphertext', () => {
  pairForTest(database, nodeA, t(0));
  const hubCredential = hubCredentials(database).get(nodeA) ?? 'none';
  expect(parseCredential(hubCredential)).toBe('hub');
  database.run('VACUUM INTO ?', [join(directory, 'backup.db')]);
  for (const name of readdirSync(directory)) {
    expect(readFileSync(join(directory, name)).includes(hubCredential), name).toBe(false);
  }
});

test('a database restored from before a revocation is held, and after the restore is confirmed the Node is revoked again', () => {
  const path = join(directory, 'hub.db');
  const issued = pairForTest(database, nodeA, t(0));
  const agentHash = credentialHash(issued.agentCredential);
  database.run('VACUUM INTO ?', [join(directory, 'before-revocation.db')]);
  nodeCredentials(database).revoke(nodeA, t(1));
  expect(nodeCredentials(database).callerFor(agentHash)).toBeUndefined();

  // The operator restores the copy while the Hub is stopped.
  database.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
  copyFileSync(join(directory, 'before-revocation.db'), path);

  // Held: no command opens the database, so the revoked credential reaches no check.
  expect(() => openDatabase(path)).toThrow(RestoreHoldError);

  const unchecked = openDatabase(path, { create: false, store: 'unchecked' });
  expect(confirmRestore(unchecked)).toEqual({ confirmed: true });
  unchecked.close();

  // The restored database trusts the Node again, which the confirmation lists. Revoking it again
  // ends its credentials, and the Hub credential of the copy still opens under the same key.
  database = openDatabase(path);
  const restored = nodeCredentials(database);
  expect(restored.callerFor(agentHash)).toEqual({ kind: 'agent', node: 'node-a' });
  expect(hubCredentials(database).get(nodeA)).toBeDefined();
  expect(restored.revoke(nodeA, t(2))).toBe('revoked');
  expect(restored.callerFor(agentHash)).toBeUndefined();
  expect(hubCredentials(database).get(nodeA)).toBeUndefined();
});
