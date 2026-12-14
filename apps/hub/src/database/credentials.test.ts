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
import { newCredentialSet, nodeCredentials, UnknownNodeError } from './credentials.js';
import { hubCredentials } from './hub-credentials.js';
import { openDatabase } from './open.js';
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

test('pairing issues an Agent and a CLI credential, and keeps only the Hub credential whole', () => {
  const store = nodeCredentials(database);
  const issued = store.pair(nodeA, t(0));
  expect(parseCredential(issued.agentCredential)).toBe('agent');
  expect(parseCredential(issued.cliCredential)).toBe('cli');

  const hubCredential = hubCredentials(database).get(nodeA);
  expect(hubCredential === undefined ? undefined : parseCredential(hubCredential)).toBe('hub');
  expect(issued.hubCredentialSha256).toBe(credentialHash(hubCredential ?? ''));
  expect(JSON.stringify(issued)).not.toContain(hubCredential);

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

test('a new set of credentials is accepted only once it is recorded for a Node', () => {
  const store = nodeCredentials(database);
  const old = store.pair(nodeA, t(0));
  const set = newCredentialSet();
  expect(parseCredential(set.hubCredential)).toBe('hub');
  expect(store.callerFor(credentialHash(set.agentCredential))).toBeUndefined();
  expect(store.callerFor(credentialHash(old.agentCredential))).toBeDefined();

  store.record(
    nodeA,
    set,
    t(10),
    {
      hashes: store.pairingHashes(nodeA),
      pairedAt: store.node(nodeA)?.pairedAt,
      revokedAt: undefined,
    },
    'http://node-a.example.com:7421',
  );
  expect(store.callerFor(credentialHash(set.agentCredential))).toEqual({
    kind: 'agent',
    node: 'node-a',
  });
  expect(store.callerFor(credentialHash(old.agentCredential))).toBeUndefined();
  expect(hubCredentials(database).get(nodeA)).toBe(set.hubCredential);
  expect(store.node(nodeA)).toMatchObject({
    agentOrigin: 'http://node-a.example.com:7421',
    pairedAt: t(10),
  });
});

test('pairing records the Agent’s address, and pairing again replaces it, or clears it when none is given', () => {
  const store = nodeCredentials(database);
  store.pair(nodeA, t(0), 'http://node-a.example.com:7421');
  expect(store.node(nodeA)?.agentOrigin).toBe('http://node-a.example.com:7421');
  store.pair(nodeA, t(10), 'https://node-a.example.com');
  expect(store.node(nodeA)?.agentOrigin).toBe('https://node-a.example.com');
  store.pair(nodeA, t(20));
  expect(store.node(nodeA)?.agentOrigin).toBeUndefined();
});

test('the Hub credential is no credential a caller of the Hub presents', () => {
  const store = nodeCredentials(database);
  const issued = store.pair(nodeA, t(0));
  expect(store.callerFor(issued.hubCredentialSha256)).toBeUndefined();
});

test('an unknown hash has no caller', () => {
  const store = nodeCredentials(database);
  store.pair(nodeA, t(0));
  expect(store.callerFor(credentialHash('anything'))).toBeUndefined();
});

test('pairing again replaces all three credentials', () => {
  const store = nodeCredentials(database);
  const first = store.pair(nodeA, t(0));
  const firstHub = hubCredentials(database).get(nodeA);
  const second = store.pair(nodeA, t(10));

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
  const a = store.pair(nodeA, t(0));
  store.pair(nodeB, t(1));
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
  const issued = store.pair(nodeA, t(0));
  const other = store.pair(nodeB, t(0));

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
  store.pair(nodeA, t(0));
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
  store.pair(nodeA, t(0));
  store.revoke(nodeA, t(10));
  const issued = store.pair(nodeA, t(20));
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
  expect(() => store.pair(nodeA, '2026-12-01T12:00:00Z')).toThrow(RangeError);
  expect(store.node(nodeA)).toBeUndefined();
});

test('the credential table refuses a malformed hash, another kind, or a second of one kind', () => {
  const store = nodeCredentials(database);
  store.pair(nodeA, t(0));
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
  const issued = credentials.pair(node, t(0));
  expect(credentials.pairingHashes(node)).toEqual({
    agentCredentialSha256: credentialHash(issued.agentCredential),
    hubCredentialSha256: issued.hubCredentialSha256,
  });
  credentials.revoke(node, t(1));
  expect(credentials.pairingHashes(node)).toBeUndefined();
});

test('recording a set refuses, changing nothing, when the Node was revoked or paired again since the caller planned', () => {
  const store = nodeCredentials(database);
  store.pair(nodeA, t(0));
  const planned = {
    hashes: store.pairingHashes(nodeA),
    pairedAt: t(0),
    revokedAt: undefined,
  };

  store.revoke(nodeA, t(10));
  expect(() => store.record(nodeA, newCredentialSet(), t(20), planned)).toThrow(/changed/u);
  expect(store.node(nodeA)?.revokedAt).toBe(t(10));
  expect(store.pairingHashes(nodeA)).toBeUndefined();

  const revoked = { hashes: undefined, pairedAt: t(0), revokedAt: t(10) };
  const replaced = store.pair(nodeA, t(30));
  expect(() => store.record(nodeA, newCredentialSet(), t(40), revoked)).toThrow(/changed/u);
  expect(store.callerFor(credentialHash(replaced.agentCredential))?.node).toBe('node-a');

  // Never paired when planned, then paired and revoked during the run: the revocation stays.
  expect(() =>
    store.record(nodeB, newCredentialSet(), t(50), {
      hashes: undefined,
      pairedAt: undefined,
      revokedAt: undefined,
    }),
  ).not.toThrow();
  const never = { hashes: undefined, pairedAt: undefined, revokedAt: undefined };
  const nodeC = nodeIdentitySchema.parse('node-c');
  store.pair(nodeC, t(60));
  store.revoke(nodeC, t(61));
  expect(() => store.record(nodeC, newCredentialSet(), t(62), never)).toThrow(/changed/u);
  expect(store.node(nodeC)?.revokedAt).toBe(t(61));

  // Paired and revoked again at the very instant of the revocation the caller planned against:
  // the revocation reads the same, and the new pairing time still tells the change.
  const nodeD = nodeIdentitySchema.parse('node-d');
  store.pair(nodeD, t(80));
  store.revoke(nodeD, t(90));
  const revokedAtNinety = { hashes: undefined, pairedAt: t(80), revokedAt: t(90) };
  store.pair(nodeD, t(90));
  store.revoke(nodeD, t(90));
  expect(() => store.record(nodeD, newCredentialSet(), t(95), revokedAtNinety)).toThrow(/changed/u);

  // What the caller planned against still holds: the set is recorded.
  const current = {
    hashes: store.pairingHashes(nodeA),
    pairedAt: store.node(nodeA)?.pairedAt,
    revokedAt: undefined,
  };
  const set = newCredentialSet();
  store.record(nodeA, set, t(70), current);
  expect(store.callerFor(credentialHash(set.agentCredential))?.node).toBe('node-a');
});

// The trust count and the restore hold (ADR-0052), through pairing and revocation.

const trustCount = (): number | undefined => {
  const file = readTrustFile(trustFilePath(join(directory, 'hub.db')));
  return file.kind === 'read' ? file.count : undefined;
};

test('each pairing and each revocation raises the trust count, and a revocation that changes nothing does not', () => {
  const store = nodeCredentials(database);
  expect(trustCount()).toBe(0);
  store.pair(nodeA, t(0));
  expect(trustCount()).toBe(1);
  store.pair(nodeA, t(1));
  expect(trustCount()).toBe(2);
  store.revoke(nodeA, t(2));
  expect(trustCount()).toBe(3);
  expect(store.revoke(nodeA, t(3))).toBe('already-revoked');
  expect(trustCount()).toBe(3);
});

test('a pairing refused because the Node changed meanwhile raises no trust count', () => {
  const store = nodeCredentials(database);
  const planned = { hashes: undefined, pairedAt: undefined, revokedAt: undefined };
  store.pair(nodeA, t(0));
  expect(() => store.record(nodeA, newCredentialSet(), t(1), planned)).toThrow(/changed/u);
  expect(trustCount()).toBe(1);
  database.close();
  database = openDatabase(join(directory, 'hub.db'));
});

test('the Hub credential is in the database, its log, and a backup only as ciphertext', () => {
  nodeCredentials(database).pair(nodeA, t(0));
  const hubCredential = hubCredentials(database).get(nodeA) ?? 'none';
  expect(parseCredential(hubCredential)).toBe('hub');
  database.run('VACUUM INTO ?', [join(directory, 'backup.db')]);
  for (const name of readdirSync(directory)) {
    expect(readFileSync(join(directory, name)).includes(hubCredential), name).toBe(false);
  }
});

test('a database restored from before a revocation is held, and after the restore is confirmed the Node is revoked again', () => {
  const path = join(directory, 'hub.db');
  const issued = nodeCredentials(database).pair(nodeA, t(0));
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
