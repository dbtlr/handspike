import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { AddOnlyFileUnreadableError } from './add-only-file.js';
import { credentialRemedy, readCredentials, writeCredentials } from './credentials.js';

let scratch = '';
let path = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
  path = join(scratch, 'credentials.json');
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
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
