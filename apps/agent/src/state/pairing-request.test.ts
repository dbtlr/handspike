import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { newPairingCode } from '@handspike/api/pairing.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { testAnchor } from '../stand-in-hub.js';
import {
  readPairingRequestFile,
  removePairingRequestFile,
  writePairingRequestFile,
} from './pairing-request.js';
import type { PairingRequestFile } from './pairing-request.js';

let path = '';

beforeEach(() => {
  path = join(makeScratchDirectory('agent-pairing-request'), 'pairing-request.json');
});

const pending: PairingRequestFile = {
  agentCredential: newCredential('agent'),
  cliCredential: newCredential('cli'),
  code: newPairingCode(),
  createdAt: '2026-12-14T09:00:00.000Z',
  hubAnchor: (await testAnchor()).certificate,
  hubOrigin: 'https://hub.example.com:7420',
  node: nodeIdentitySchema.parse('node-a'),
  signature: credentialHash('a signature'),
};

test('a missing file reads as no pairing request', () => {
  expect(readPairingRequestFile(path, process.platform)).toBeUndefined();
});

test('a pairing request file is written mode 0600 and reads back whole', () => {
  writePairingRequestFile(path, pending, process.platform);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readPairingRequestFile(path, process.platform)).toEqual(pending);
});

test('a reader ignores a key a later version added', () => {
  writePairingRequestFile(path, pending, process.platform);
  const text = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...text, later_key: [1] }));
  expect(readPairingRequestFile(path, process.platform)).toEqual(pending);
});

test.each([
  ['not JSON', 'not json'],
  ['without a code', JSON.stringify({ node: 'node-a' })],
])('a file that is %s reads as absent and is removed', (_why, text) => {
  writeFileSync(path, text);
  expect(readPairingRequestFile(path, process.platform)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});

test('a file with a plain HTTP origin reads as absent and is removed', () => {
  writePairingRequestFile(path, pending, process.platform);
  const text = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...text, hub_origin: 'http://hub.example.com:7420' }));
  expect(readPairingRequestFile(path, process.platform)).toBeUndefined();
  expect(existsSync(path)).toBe(false);
});

test('removing the file leaves none, and removing none is no error', () => {
  writePairingRequestFile(path, pending, process.platform);
  removePairingRequestFile(path, process.platform);
  expect(existsSync(path)).toBe(false);
  removePairingRequestFile(path, process.platform);
});
