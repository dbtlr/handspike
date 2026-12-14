import { chmodSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { readKeyFile, StoreKeyUnreadableError, writeKeyFile } from './key-file.js';
import { newStoreKey } from './seal.js';

let folder = '';
let path = '';
const platform = process.platform;

beforeEach(() => {
  folder = makeScratchDirectory('hub-key-file');
  path = join(folder, 'hub.db.store-key');
});

test('a key file reads back as the key that was written', () => {
  const key = newStoreKey();
  writeKeyFile(path, key, platform);
  const read = readKeyFile(path);
  expect(read?.id).toBe(key.id);
  expect(Buffer.from(read?.key ?? []).equals(key.key)).toBe(true);
});

test('a key file is written with mode 0600 and leaves no temporary file', () => {
  writeKeyFile(path, newStoreKey(), platform);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(folder)).toEqual(['hub.db.store-key']);
});

test('a missing key file reads as none', () => {
  expect(readKeyFile(path)).toBeUndefined();
});

test('a key file left readable by others is closed to them before it is read', () => {
  writeKeyFile(path, newStoreKey(), platform);
  chmodSync(path, 0o644);
  expect(readKeyFile(path)).toBeDefined();
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('writing a key keeps the fields a later version added', () => {
  writeKeyFile(path, newStoreKey(), platform);
  const first: unknown = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...(first as object), later_field: { kept: true } }));
  const read = readKeyFile(path);
  expect(read).toBeDefined();
  const next = newStoreKey();
  writeKeyFile(path, next, platform, read?.rest);
  const second = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  expect(second.later_field).toEqual({ kept: true });
  expect(second.key_id).toBe(next.id);
});

test.each([
  ['not JSON', 'not json at all'],
  ['not an object', '[1, 2]'],
  [
    'a key of the wrong length',
    JSON.stringify({ format: 1, key: 'c2hvcnQ', key_id: 'a'.repeat(22) }),
  ],
  ['no key identity', JSON.stringify({ format: 1, key: Buffer.alloc(32).toString('base64url') })],
  [
    'a later format',
    JSON.stringify({
      format: 2,
      key: Buffer.alloc(32).toString('base64url'),
      key_id: 'a'.repeat(22),
    }),
  ],
])('a key file that holds %s is refused, and the message holds none of its text', (_, text) => {
  writeFileSync(path, text, { mode: 0o600 });
  let message = '';
  try {
    readKeyFile(path);
  } catch (error) {
    expect(error).toBeInstanceOf(StoreKeyUnreadableError);
    message = String(error);
  }
  expect(message).toContain(path);
  expect(message).not.toContain('c2hvcnQ');
  expect(message).not.toContain('not json at all');
});

test('the error for an unreadable key file never holds the key', () => {
  const key = newStoreKey();
  const text = Buffer.from(key.key).toString('base64url');
  writeFileSync(path, `{"format":1,"key":"${text}","key_id":`, { mode: 0o600 });
  expect(() => readKeyFile(path)).toThrow(StoreKeyUnreadableError);
  try {
    readKeyFile(path);
  } catch (error) {
    expect(String(error)).not.toContain(text);
    expect(JSON.stringify(error)).not.toContain(text);
  }
});
