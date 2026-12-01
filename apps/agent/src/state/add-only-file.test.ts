import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { AddOnlyFileUnreadableError, readAddOnlyFile, writeAddOnlyFile } from './add-only-file.js';
import type { AddOnlyObject } from './add-only-file.js';

// A path whose `chmod` answers EPERM, as for a file another account owns or an immutable one, which
// a test cannot make.
const refusedChmod = vi.hoisted(() => ({ path: '' }));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<{ readonly chmodSync: typeof chmodSync }>();
  return {
    ...fs,
    chmodSync: (...args: Parameters<typeof fs.chmodSync>) => {
      if (args[0] === refusedChmod.path) {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      }
      fs.chmodSync(...args);
    },
  };
});

const remedy = 'Restore it.';
let scratch = '';
let path = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
  path = join(scratch, 'store.json');
});

afterEach(() => {
  refusedChmod.path = '';
  chmodSync(scratch, 0o700);
  rmSync(scratch, { recursive: true });
});

test('a missing file reads as an empty object and is not created', () => {
  expect(readAddOnlyFile(path, remedy)).toEqual({});
  expect(existsSync(path)).toBe(false);
});

test('a written file reads back, nested keys included', () => {
  const value = { pairing: { hub: 'node-a', keys: [1, 'two', null, true] }, token: 'abc' };
  writeAddOnlyFile(path, value, process.platform);
  expect(readAddOnlyFile(path, remedy)).toEqual(value);
});

test('an empty store is written as {}', () => {
  writeAddOnlyFile(path, {}, process.platform);
  expect(readFileSync(path, 'utf8')).toBe('{}');
});

test('a key it does not know survives a read and a rewrite', () => {
  writeFileSync(path, '{"later_key":{"inner":[1,2]},"known":1}');
  const read = readAddOnlyFile(path, remedy);
  writeAddOnlyFile(path, { ...read, known: 2 }, process.platform);
  expect(readAddOnlyFile(path, remedy)).toEqual({ known: 2, later_key: { inner: [1, 2] } });
});

test.each([
  ['not JSON', '{"a":'],
  ['an empty file', ''],
  ['an array', '[1]'],
  ['an empty array', '[]'],
  ['negative zero', '{"a":-0}'],
  ['null', 'null'],
  ['a key outside the grammar', '{"Upper":1}'],
  ['a nested key outside the grammar', '{"a":{"b-c":1}}'],
  ['a key inside an array outside the grammar', '{"a":[{"x y":1}]}'],
  ['__proto__', '{"__proto__":{"a":1}}'],
])('a file holding %s is unreadable, naming the path and the remedy', (_name, text) => {
  writeFileSync(path, text);
  expect(() => readAddOnlyFile(path, remedy)).toThrow(AddOnlyFileUnreadableError);
  expect(() => readAddOnlyFile(path, remedy)).toThrow(path);
  expect(() => readAddOnlyFile(path, remedy)).toThrow(remedy);
});

test('a file that is not UTF-8 is unreadable, not read with replacement characters', () => {
  writeFileSync(
    path,
    Buffer.concat([Buffer.from('{"a":"'), Buffer.from([255]), Buffer.from('"}')]),
  );
  expect(() => readAddOnlyFile(path, remedy)).toThrow(AddOnlyFileUnreadableError);
});

test('a folder at the path is unreadable', () => {
  mkdirSync(path);
  expect(() => readAddOnlyFile(path, remedy)).toThrow(AddOnlyFileUnreadableError);
});

test('reading sets the file to mode 0600', () => {
  writeFileSync(path, '{}', { mode: 0o644 });
  chmodSync(path, 0o644);
  readAddOnlyFile(path, remedy);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a file the Agent cannot set to 0600 is refused, without guessing why', () => {
  writeFileSync(path, '{"a":1}', { mode: 0o644 });
  chmodSync(path, 0o644);
  refusedChmod.path = path;
  expect(() => readAddOnlyFile(path, remedy)).toThrow(
    `The Agent cannot read ${path}: the Agent cannot set it to mode 0600. ${remedy}`,
  );
  expect(statSync(path).mode & 0o777).toBe(0o644);
});

test('a write with a key outside the grammar throws TypeError and writes nothing', () => {
  expect(() => writeAddOnlyFile(path, { Bad: 1 }, process.platform)).toThrow(TypeError);
  expect(() => writeAddOnlyFile(path, { good: [{ 'bad key': 1 }] }, process.platform)).toThrow(
    TypeError,
  );
  expect(existsSync(path)).toBe(false);
});

test('a write of a value JSON cannot carry exactly throws TypeError and writes nothing', () => {
  writeAddOnlyFile(path, { kept: 1 }, process.platform);
  const notJson = { kept: Number.NaN } as unknown as AddOnlyObject;
  expect(() => writeAddOnlyFile(path, notJson, process.platform)).toThrow(TypeError);
  expect(readAddOnlyFile(path, remedy)).toEqual({ kept: 1 });
});
