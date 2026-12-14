import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { testAnchor } from '../stand-in-hub.js';
import { AddOnlyFileUnreadableError } from './add-only-file.js';
import {
  credentialRemedy,
  pairingOf,
  readCredentials,
  withPairing,
  writeCredentials,
} from './credentials.js';
import type { Pairing } from './credentials.js';

let scratch = '';
let path = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-credentials');
  path = join(scratch, 'credentials.json');
});

test('a missing store reads as empty', () => {
  expect(readCredentials(path)).toEqual({});
});

test('a store keeps every key a later version wrote across a rewrite', () => {
  writeFileSync(path, '{"hub_key":"abc"}');
  writeCredentials(path, readCredentials(path), process.platform);
  expect(readCredentials(path)).toEqual({ hub_key: 'abc' });
});

test('an unreadable store stops the Agent with the credential remedy', () => {
  writeFileSync(path, 'not json');
  expect(() => readCredentials(path)).toThrow(AddOnlyFileUnreadableError);
  expect(() => readCredentials(path)).toThrow(credentialRemedy);
});

const anchor = await testAnchor();

const stored = {
  agent_credential: newCredential('agent'),
  hub_anchor: anchor.certificate,
  hub_credential_sha256: credentialHash(newCredential('hub')),
  hub_origin: 'https://hub.example.com:7420',
  node: 'node-a',
};

const { hub_credential_sha256: _hash, ...withoutHash } = stored;
const { hub_anchor: _anchor, ...withoutAnchor } = stored;

test('a store with the five pairing keys reads as paired', () => {
  expect(pairingOf({ ...stored, later: 1 })).toEqual({
    agentCredential: stored.agent_credential,
    hubAnchor: anchor.certificate,
    hubCredentialSha256: stored.hub_credential_sha256,
    hubOrigin: stored.hub_origin,
    node: 'node-a',
  });
});

test.each([
  ['empty', {}],
  ['without the Hub credential hash', withoutHash],
  ['without an anchor, as a pairing bundle wrote it', withoutAnchor],
  ['with an anchor that is not a certificate', { ...stored, hub_anchor: 'not a certificate' }],
  ['with a plain HTTP Hub origin', { ...stored, hub_origin: 'http://hub.example.com:7420' }],
  ['with a malformed hash', { ...stored, hub_credential_sha256: 'abc' }],
  ['with a Hub that is not an origin', { ...stored, hub_origin: 'hub.example.com' }],
  ['with a CLI credential for the Agent', { ...stored, agent_credential: newCredential('cli') }],
  ['with a Node that is not a DNS label', { ...stored, node: 'Node A' }],
  ['with a number for the Node', { ...stored, node: 1 }],
])('a store %s reads as unpaired', (_why, store) => {
  expect(pairingOf(store)).toBeUndefined();
});

test('a pairing sets its keys and keeps every other key, a later version’s included', () => {
  writeFileSync(path, JSON.stringify({ ...stored, later_key: { a: [1] }, node: 'node-old' }));
  const pairing = pairingOf({ ...stored, node: 'node-b' });
  expect(pairing).toBeDefined();
  writeCredentials(path, withPairing(readCredentials(path), pairing as Pairing), process.platform);
  expect(readCredentials(path)).toEqual({ ...stored, later_key: { a: [1] }, node: 'node-b' });
});
