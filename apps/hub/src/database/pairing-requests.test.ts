import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import {
  approvalProof,
  endedPairingRequestKeptMs,
  newPairingCode,
  pairingCodeDigest,
  pairingRequestLifetimeMs,
  pairingSignature,
} from '@handspike/api/pairing.js';
import type { PairingCode, PairingRequest } from '@handspike/api/pairing.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readState } from '../store/state.js';
import { nodeCredentials } from './credentials.js';
import { hubCredentials } from './hub-credentials.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';
import { pairingRequests } from './pairing-requests.js';

let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-pairing-requests'), 'hub.db'));
});

afterEach(() => {
  database.close();
});

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const anchorSha256 = 'f'.repeat(64);
const minute = 60 * 1000;
const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 11, 14, 12) + offsetMs).toISOString();

/** What an Agent makes for one pairing request: its credentials, a code, and the request it posts. */
function agentAsks(node: NodeIdentity = nodeA, anchor = anchorSha256) {
  const agentCredential = newCredential('agent');
  const cliCredential = newCredential('cli');
  const code = newPairingCode();
  const signed = {
    agentCredentialSha256: credentialHash(agentCredential),
    anchorSha256: anchor,
    cliCredentialSha256: credentialHash(cliCredential),
    node,
  };
  const request: PairingRequest = {
    agent_credential_sha256: signed.agentCredentialSha256,
    cli_credential_sha256: signed.cliCredentialSha256,
    node,
    signature: pairingSignature(code, signed),
  };
  return { agentCredential, cliCredential, code, request };
}

const approve = (
  code: PairingCode,
  now: string,
  { node = nodeA, replace = false }: { node?: NodeIdentity; replace?: boolean } = {},
) =>
  pairingRequests(database).approve({
    agentOrigin: undefined,
    anchorSha256,
    code,
    node,
    now,
    replace,
  });

const spent = (code: PairingCode): boolean =>
  database.query('SELECT 1 FROM spent_code WHERE digest = ?').get(pairingCodeDigest(code)) !== null;

test('a posted pairing request is pending for 15 minutes, and grants nothing', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  const expiresAt = t(pairingRequestLifetimeMs);
  expect(requests.post(asked.request, t(0))).toEqual({
    answer: { expires_at: expiresAt, state: 'pending' },
    kind: 'held',
  });
  expect(requests.read(asked.request.signature, t(1))).toEqual({
    expires_at: expiresAt,
    state: 'pending',
  });
  expect(
    nodeCredentials(database).callerFor(credentialHash(asked.agentCredential)),
  ).toBeUndefined();
  expect(nodeCredentials(database).node(nodeA)).toBeUndefined();
  expect(requests.read(asked.request.signature, expiresAt)).toEqual({ state: 'expired' });
});

test('posting a pairing request the Hub holds changes nothing and answers its state', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  expect(requests.post(asked.request, t(5 * minute))).toEqual({
    answer: { expires_at: t(pairingRequestLifetimeMs), state: 'pending' },
    kind: 'held',
  });
  expect(requests.pending(t(5 * minute))).toHaveLength(1);
});

test('a signature the Hub does not hold reads as not held', () => {
  expect(pairingRequests(database).read('0'.repeat(64), t(0))).toBeUndefined();
});

test('the Hub holds at most 4 pending pairing requests for one Node identity', () => {
  const requests = pairingRequests(database);
  for (let index = 0; index < 4; index += 1) {
    expect(requests.post(agentAsks().request, t(index)).kind).toBe('held');
  }
  expect(requests.post(agentAsks().request, t(4))).toEqual({ kind: 'full' });
  expect(requests.post(agentAsks(nodeB).request, t(4)).kind).toBe('held');
  // Once the first expires, it no longer counts.
  expect(requests.post(agentAsks().request, t(pairingRequestLifetimeMs)).kind).toBe('held');
});

test('the Hub holds at most 64 pending pairing requests in all', () => {
  const requests = pairingRequests(database);
  for (let index = 0; index < 64; index += 1) {
    const node = nodeIdentitySchema.parse(`node-${index}`);
    expect(requests.post(agentAsks(node).request, t(0)).kind).toBe('held');
  }
  expect(requests.post(agentAsks(nodeIdentitySchema.parse('node-x')).request, t(0))).toEqual({
    kind: 'full',
  });
});

test('a refused pairing request is ended, kept for one day, then dropped, and does not count', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  const [listed] = requests.pending(t(0));
  expect(requests.refuse(listed?.number ?? 0, t(minute))).toEqual({
    node: 'node-a',
    outcome: 'refused',
  });
  expect(requests.pending(t(minute))).toEqual([]);
  expect(requests.read(asked.request.signature, t(2 * minute))).toEqual({ state: 'refused' });
  expect(requests.read(asked.request.signature, t(minute + endedPairingRequestKeptMs - 1))).toEqual(
    { state: 'refused' },
  );
  expect(requests.read(asked.request.signature, t(minute + endedPairingRequestKeptMs))).toBe(
    undefined,
  );
});

test('an expired pairing request is kept for one day after it expired, then dropped', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  const ends = pairingRequestLifetimeMs;
  expect(requests.read(asked.request.signature, t(ends + endedPairingRequestKeptMs - 1))).toEqual({
    state: 'expired',
  });
  expect(requests.read(asked.request.signature, t(ends + endedPairingRequestKeptMs))).toBe(
    undefined,
  );
});

test('refusing a number that names no pending pairing request changes nothing', () => {
  const requests = pairingRequests(database);
  expect(requests.refuse(7, t(0))).toEqual({ outcome: 'not-pending' });
  requests.post(agentAsks().request, t(0));
  const number = requests.pending(t(0))[0]?.number ?? 0;
  expect(requests.refuse(number, t(pairingRequestLifetimeMs))).toEqual({ outcome: 'not-pending' });
});

test('numbers are never given twice', () => {
  const requests = pairingRequests(database);
  requests.post(agentAsks().request, t(0));
  const first = requests.pending(t(0))[0]?.number ?? 0;
  requests.refuse(first, t(0));
  requests.post(agentAsks().request, t(endedPairingRequestKeptMs + 1));
  const second = requests.pending(t(endedPairingRequestKeptMs + 1))[0]?.number ?? 0;
  expect(second).toBeGreaterThan(first);
});

test('the pending list says what the Hub holds under each identity', () => {
  const credentials = nodeCredentials(database);
  const nodeC = nodeIdentitySchema.parse('node-c');
  const nodeD = nodeIdentitySchema.parse('node-d');
  pairForTest(database, nodeB, t(0));
  pairForTest(database, nodeC, t(0));
  credentials.revoke(nodeC, t(0));
  pairForTest(database, nodeD, t(0));
  hubCredentials(database).remove(nodeD);
  const requests = pairingRequests(database);
  for (const node of [nodeA, nodeB, nodeC, nodeD]) {
    requests.post(agentAsks(node).request, t(1));
  }
  expect(
    requests.pending(t(2)).map(({ held, node, arrivedAt, expiresAt }) => ({
      arrivedAt,
      expiresAt,
      held,
      node,
    })),
  ).toEqual([
    {
      arrivedAt: t(1),
      expiresAt: t(1 + pairingRequestLifetimeMs),
      held: 'nothing',
      node: 'node-a',
    },
    {
      arrivedAt: t(1),
      expiresAt: t(1 + pairingRequestLifetimeMs),
      held: 'pairing',
      node: 'node-b',
    },
    {
      arrivedAt: t(1),
      expiresAt: t(1 + pairingRequestLifetimeMs),
      held: 'revocation',
      node: 'node-c',
    },
    {
      arrivedAt: t(1),
      expiresAt: t(1 + pairingRequestLifetimeMs),
      held: 'pair-again',
      node: 'node-d',
    },
  ]);
});

test('approval pairs the Node with the hashes its Agent sent and answers the read with the proof', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  const before = readState(database)?.count ?? 0;
  expect(
    requests.approve({
      agentOrigin: 'http://node-a.example.com:7421',
      anchorSha256,
      code: asked.code,
      node: nodeA,
      now: t(minute),
      replace: false,
    }),
  ).toEqual({ node: 'node-a', outcome: 'approved', replaced: false });

  const credentials = nodeCredentials(database);
  expect(credentials.callerFor(credentialHash(asked.agentCredential))).toEqual({
    kind: 'agent',
    node: 'node-a',
  });
  expect(credentials.callerFor(credentialHash(asked.cliCredential))).toEqual({
    kind: 'cli',
    node: 'node-a',
  });
  expect(credentials.node(nodeA)).toMatchObject({
    agentOrigin: 'http://node-a.example.com:7421',
    pairedAt: t(minute),
  });
  expect(readState(database)?.count).toBe(before + 1);
  expect(spent(asked.code)).toBe(true);

  const hubCredential = hubCredentials(database).get(nodeA) ?? '';
  const hubCredentialSha256 = credentialHash(hubCredential);
  expect(requests.read(asked.request.signature, t(2 * minute))).toEqual({
    hub_credential_sha256: hubCredentialSha256,
    proof: approvalProof(asked.code, { hubCredentialSha256, signature: asked.request.signature }),
    state: 'approved',
  });
  // An approved pairing request answers for as long as its pairing stands, past any lifetime.
  expect(requests.read(asked.request.signature, t(3 * endedPairingRequestKeptMs))).toMatchObject({
    state: 'approved',
  });
});

test('approval refuses every other pending pairing request for that identity', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  const other = agentAsks();
  const elsewhere = agentAsks(nodeB);
  for (const { request } of [asked, other, elsewhere]) {
    requests.post(request, t(0));
  }
  expect(approve(asked.code, t(1)).outcome).toBe('approved');
  expect(requests.read(other.request.signature, t(2))).toEqual({ state: 'refused' });
  expect(requests.read(elsewhere.request.signature, t(2))?.state).toBe('pending');
});

test('an approved pairing request is dropped once its Node is revoked or paired again', () => {
  const requests = pairingRequests(database);
  const first = agentAsks();
  requests.post(first.request, t(0));
  approve(first.code, t(1));
  nodeCredentials(database).revoke(nodeA, t(2));
  expect(requests.read(first.request.signature, t(3))).toBeUndefined();

  const second = agentAsks();
  requests.post(second.request, t(4));
  approve(second.code, t(5));
  pairForTest(database, nodeA, t(6));
  expect(requests.read(second.request.signature, t(7))).toBeUndefined();
});

test('a code given before stays spent', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  approve(asked.code, t(1));
  expect(approve(asked.code, t(2))).toEqual({ outcome: 'spent' });
});

test('a code that makes no signature the Hub holds for that identity is not recorded', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  const wrong = newPairingCode();
  expect(approve(wrong, t(1))).toEqual({ outcome: 'no-match' });
  expect(spent(wrong)).toBe(false);
  // The right code for another identity matches nothing either.
  expect(approve(asked.code, t(1), { node: nodeB })).toEqual({ outcome: 'no-match' });
  expect(spent(asked.code)).toBe(false);
  expect(requests.read(asked.request.signature, t(2))?.state).toBe('pending');
});

test('a pairing request made against another anchor matches no code on this Hub', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks(nodeA, 'e'.repeat(64));
  requests.post(asked.request, t(0));
  expect(approve(asked.code, t(1))).toEqual({ outcome: 'no-match' });
});

test('a code that makes the signature of an ended pairing request is spent', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  expect(approve(asked.code, t(pairingRequestLifetimeMs))).toEqual({ outcome: 'ended' });
  expect(spent(asked.code)).toBe(true);
  expect(approve(asked.code, t(pairingRequestLifetimeMs + 1))).toEqual({ outcome: 'spent' });
});

test('a code that makes the signature of two pairing requests is spent, and refuses both', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(0));
  // A party that read the code posts its own pairing request with it.
  const agentCredentialSha256 = credentialHash(newCredential('agent'));
  const cliCredentialSha256 = credentialHash(newCredential('cli'));
  const copied: PairingRequest = {
    agent_credential_sha256: agentCredentialSha256,
    cli_credential_sha256: cliCredentialSha256,
    node: nodeA,
    signature: pairingSignature(asked.code, {
      agentCredentialSha256,
      anchorSha256,
      cliCredentialSha256,
      node: nodeA,
    }),
  };
  requests.post(copied, t(1));
  expect(approve(asked.code, t(2))).toEqual({ outcome: 'several' });
  expect(spent(asked.code)).toBe(true);
  expect(requests.read(asked.request.signature, t(3))).toEqual({ state: 'refused' });
  expect(requests.read(copied.signature, t(3))).toEqual({ state: 'refused' });
  expect(nodeCredentials(database).node(nodeA)).toBeUndefined();
});

// What another party that read a code can post: a pairing request of its own, under any identity,
// signed with that code.
function rivalAsks(code: PairingCode, node: NodeIdentity): PairingRequest {
  const signed = {
    agentCredentialSha256: credentialHash(newCredential('agent')),
    anchorSha256,
    cliCredentialSha256: credentialHash(newCredential('cli')),
    node,
  };
  return {
    agent_credential_sha256: signed.agentCredentialSha256,
    cli_credential_sha256: signed.cliCredentialSha256,
    node,
    signature: pairingSignature(code, signed),
  };
}

test('a code whose pairing request was refused approves nothing under another identity, and is spent', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks(nodeA);
  requests.post(asked.request, t(0));
  requests.refuse(requests.pending(t(0))[0]?.number ?? 0, t(1000));
  const rival = rivalAsks(asked.code, nodeB);
  requests.post(rival, t(2000));

  expect(approve(asked.code, t(3000), { node: nodeB })).toEqual({ outcome: 'several' });
  expect(nodeCredentials(database).node(nodeB)).toBeUndefined();
  expect(requests.read(rival.signature, t(3000))).toEqual({ state: 'refused' });
  expect(approve(asked.code, t(4000), { node: nodeB })).toEqual({ outcome: 'spent' });
});

test('a code whose pairing request expired approves nothing under another identity', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks(nodeA);
  requests.post(asked.request, t(0));
  const after = pairingRequestLifetimeMs + 1000;
  const rival = rivalAsks(asked.code, nodeB);
  requests.post(rival, t(after));

  expect(approve(asked.code, t(after + 1000), { node: nodeB })).toEqual({ outcome: 'several' });
  expect(nodeCredentials(database).node(nodeB)).toBeUndefined();
});

test('a code that makes pending pairing requests under two identities approves neither, and refuses both', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks(nodeA);
  requests.post(asked.request, t(0));
  const rival = rivalAsks(asked.code, nodeB);
  requests.post(rival, t(1000));

  expect(approve(asked.code, t(2000), { node: nodeB })).toEqual({ outcome: 'several' });
  expect(requests.read(asked.request.signature, t(2000))).toEqual({ state: 'refused' });
  expect(requests.read(rival.signature, t(2000))).toEqual({ state: 'refused' });
  expect(approve(asked.code, t(3000))).toEqual({ outcome: 'spent' });
});

test('a code given with the wrong Node identity matches nothing there, and still approves its own', () => {
  const requests = pairingRequests(database);
  const asked = agentAsks(nodeA);
  requests.post(asked.request, t(0));

  expect(approve(asked.code, t(1000), { node: nodeB })).toEqual({ outcome: 'no-match' });
  expect(approve(asked.code, t(2000))).toMatchObject({ outcome: 'approved' });
});

test('a pairing request that names a paired Node needs --replace, and the code is not spent', () => {
  const credentials = nodeCredentials(database);
  const old = pairForTest(database, nodeA, t(0));
  const requests = pairingRequests(database);
  const asked = agentAsks();
  requests.post(asked.request, t(1));
  expect(approve(asked.code, t(2))).toEqual({ outcome: 'paired' });
  expect(spent(asked.code)).toBe(false);
  expect(credentials.callerFor(credentialHash(old.agentCredential))).toBeDefined();
  expect(requests.read(asked.request.signature, t(3))?.state).toBe('pending');

  expect(approve(asked.code, t(3), { replace: true })).toEqual({
    node: 'node-a',
    outcome: 'approved',
    replaced: true,
  });
  expect(credentials.callerFor(credentialHash(old.agentCredential))).toBeUndefined();
  expect(credentials.callerFor(credentialHash(old.cliCredential))).toBeUndefined();
  expect(hubCredentials(database).get(nodeA)).not.toBe(old.hubCredential);
});

test('a revoked Node, and one to pair again, need no --replace', () => {
  const credentials = nodeCredentials(database);
  pairForTest(database, nodeA, t(0));
  credentials.revoke(nodeA, t(1));
  pairForTest(database, nodeB, t(0));
  hubCredentials(database).remove(nodeB);
  const requests = pairingRequests(database);
  const forA = agentAsks(nodeA);
  const forB = agentAsks(nodeB);
  requests.post(forA.request, t(2));
  requests.post(forB.request, t(2));
  expect(approve(forA.code, t(3))).toMatchObject({ outcome: 'approved', replaced: false });
  expect(credentials.node(nodeA)?.revokedAt).toBeUndefined();
  expect(approve(forB.code, t(3), { node: nodeB })).toMatchObject({
    outcome: 'approved',
    replaced: false,
  });
  expect(credentials.callerFor(credentialHash(forB.agentCredential))).toBeDefined();
});
