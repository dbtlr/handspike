import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialSchema, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { readCliCredentialFile } from '@handspike/service/cli-credential.js';
import { temporarySuffix } from '@handspike/service/durable.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { testAnchor } from '../stand-in-hub.js';
import { writeCliCredentialFile } from './cli-credential.js';
import { UnsafeStateFolderError } from './folder.js';

let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-cli-credential');
});

const uid = process.getuid?.() ?? 0;
const warnings: string[] = [];
const writing = {
  platform: process.platform,
  uid,
  warn: (message: string) => {
    warnings.push(message);
  },
};

const file = {
  credential: credentialSchema('cli').parse(newCredential('cli')),
  hub_anchor: (await testAnchor()).certificate,
  hub_origin: 'https://hub.example.com:7420',
  node: nodeIdentitySchema.parse('node-a'),
};

test('the CLI credential file is written mode 0600 in a folder of mode 0700, as the CLI reads it', () => {
  const path = join(scratch, 'state', 'handspike', 'credential.json');
  writeCliCredentialFile(path, file, writing);
  expect(readCliCredentialFile(path)).toEqual(file);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(scratch, 'state', 'handspike')).mode & 0o777).toBe(0o700);
});

test('writing the file removes what a crashed earlier write left beside it', () => {
  const folder = join(scratch, 'handspike');
  mkdirSync(folder, { mode: 0o700 });
  const leftover = join(folder, `credential.json${temporarySuffix}0123456789abcdef`);
  const unrelated = join(folder, 'notes.txt');
  writeFileSync(leftover, JSON.stringify(file));
  writeFileSync(unrelated, 'kept');
  writeCliCredentialFile(join(folder, 'credential.json'), file, writing);
  expect(existsSync(leftover)).toBe(false);
  expect(readFileSync(unrelated, 'utf8')).toBe('kept');
});

test('the file is never written into a folder other accounts can write, and its own folder is closed', () => {
  const folder = join(scratch, 'handspike');
  mkdirSync(folder, { mode: 0o700 });
  chmodSync(folder, 0o777);
  expect(() => writeCliCredentialFile(join(folder, 'credential.json'), file, writing)).toThrow(
    UnsafeStateFolderError,
  );
  expect(existsSync(join(folder, 'credential.json'))).toBe(false);
  chmodSync(folder, 0o755);
  writeCliCredentialFile(join(folder, 'credential.json'), file, writing);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
});
