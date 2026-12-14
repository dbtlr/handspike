import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { defaultCliCredentialPath, readCliCredentialFile } from './cli-credential.js';
import { makeTrustAnchor } from './hub-identity.js';
import { NoStateFolderError } from './state-folder.js';

let scratch = '';
let path = '';

beforeEach(() => {
  scratch = makeScratchDirectory('service-cli-credential');
  path = join(scratch, 'handspike', 'credential.json');
  mkdirSync(join(scratch, 'handspike'));
});

const anchor = await makeTrustAnchor(runOpenssl);

const file = {
  credential: newCredential('cli'),
  hub_anchor: anchor.certificate,
  hub_origin: 'https://hub.example.com:7420',
  node: 'node-a',
};

const { hub_anchor: _anchor, ...withoutAnchor } = file;

test('the file is credential.json in .local/state/handspike under the home, whatever XDG_STATE_HOME says', () => {
  expect(defaultCliCredentialPath({ HOME: '/home/user' })).toBe(
    '/home/user/.local/state/handspike/credential.json',
  );
  expect(defaultCliCredentialPath({ HOME: '/home/user', XDG_STATE_HOME: '/state' })).toBe(
    '/home/user/.local/state/handspike/credential.json',
  );
  expect(() => defaultCliCredentialPath({})).toThrow(NoStateFolderError);
  expect(() => defaultCliCredentialPath({ HOME: 'home', XDG_STATE_HOME: '/state' })).toThrow(
    NoStateFolderError,
  );
});

test('without a usable HOME, the failure names HOME alone, since XDG_STATE_HOME cannot help', () => {
  for (const env of [{}, { HOME: 'home', XDG_STATE_HOME: '/state' }]) {
    expect(() => defaultCliCredentialPath(env)).toThrow(
      'No folder to keep state in: HOME is unset or not an absolute path. Set it.',
    );
  }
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
  ['no trust anchor, as a pairing bundle wrote it', JSON.stringify(withoutAnchor)],
  ['a trust anchor that is not a certificate', JSON.stringify({ ...file, hub_anchor: 'pem' })],
  [
    'a plain http Hub origin',
    JSON.stringify({ ...file, hub_origin: 'http://hub.example.com:7420' }),
  ],
])('a file holding %s reads as no credential', (_why, text) => {
  writeFileSync(path, text);
  expect(readCliCredentialFile(path)).toBeUndefined();
});
