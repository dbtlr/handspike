import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { defaultCliCredentialPath, readCliCredentialFile } from './cli-credential.js';
import { makeScratchDirectory } from './scratch-directory.js';
import { NoStateFolderError } from './state-folder.js';

let scratch = '';
let path = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
  path = join(scratch, 'handspike', 'credential.json');
  mkdirSync(join(scratch, 'handspike'));
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

const file = {
  credential: newCredential('cli'),
  hub_origin: 'http://hub.example.com:7420',
  node: 'node-a',
};

test('the file is credential.json in the handspike state folder', () => {
  expect(defaultCliCredentialPath({ HOME: '/home/user', XDG_STATE_HOME: '/state' })).toBe(
    '/state/handspike/credential.json',
  );
  expect(defaultCliCredentialPath({ HOME: '/home/user' })).toBe(
    '/home/user/.local/state/handspike/credential.json',
  );
  expect(() => defaultCliCredentialPath({})).toThrow(NoStateFolderError);
});

test('a file reads as its fields, ignoring a field it does not know', () => {
  writeFileSync(path, JSON.stringify({ ...file, later: { a: 1 } }));
  expect(readCliCredentialFile(path)).toEqual(file);
});

test('a missing file reads as no credential', () => {
  expect(readCliCredentialFile(join(scratch, 'none.json'))).toBeUndefined();
});

test.each([
  ['not JSON', 'nope'],
  ['not an object', '[]'],
  ['another kind of credential', JSON.stringify({ ...file, credential: newCredential('agent') })],
  [
    'a hash for the credential',
    JSON.stringify({ ...file, credential: credentialHash(file.credential) }),
  ],
  [
    'a Hub that is not an origin',
    JSON.stringify({ ...file, hub_origin: 'http://hub.example.com/api' }),
  ],
  ['no Node', JSON.stringify({ credential: file.credential, hub_origin: file.hub_origin })],
])('a file holding %s reads as no credential', (_why, text) => {
  writeFileSync(path, text);
  expect(readCliCredentialFile(path)).toBeUndefined();
});
