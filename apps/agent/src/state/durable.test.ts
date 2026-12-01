import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { syncDescriptor, syncFolder, syncFullyWith, writeFileDurably } from './durable.js';

const onDarwin = process.platform === 'darwin';
let scratch = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

test.skipIf(!onDarwin)('on darwin a full flush of an open file succeeds', () => {
  const fd = openSync(join(scratch, 'file'), 'w', 0o600);
  try {
    expect(() => syncDescriptor(fd, 'darwin')).not.toThrow();
  } finally {
    closeSync(fd);
  }
});

test.skipIf(!onDarwin)('on darwin a full flush that fails for a bad descriptor throws', () => {
  expect(() => syncDescriptor(99_999, 'darwin')).toThrow(/F_FULLFSYNC/);
});

test('elsewhere a flush of a bad descriptor throws, as fsync does', () => {
  expect(() => syncDescriptor(99_999, 'linux')).toThrow();
});

test('a full flush the file system does not support falls back to fsync', () => {
  for (const errno of [45, 22]) {
    const flushed: number[] = [];
    syncFullyWith(
      7,
      () => errno,
      (fd) => flushed.push(fd),
    );
    expect(flushed).toEqual([7]);
  }
});

test('a full flush that fails for any other reason throws, and does not fall back', () => {
  const flushed: number[] = [];
  expect(() =>
    syncFullyWith(
      7,
      () => 5,
      (fd) => flushed.push(fd),
    ),
  ).toThrow(/errno 5/);
  expect(flushed).toEqual([]);
});

test('a full flush that succeeds does not also fsync', () => {
  const flushed: number[] = [];
  syncFullyWith(
    7,
    () => 0,
    (fd) => flushed.push(fd),
  );
  expect(flushed).toEqual([]);
});

test('a folder flushes', () => {
  expect(() => syncFolder(scratch, process.platform)).not.toThrow();
});

test('a durable write replaces the file whole, at mode 0600, and leaves no temporary file', () => {
  const path = join(scratch, 'store.json');
  writeFileDurably(path, 'first', process.platform);
  writeFileDurably(path, 'second', process.platform);
  expect(readFileSync(path, 'utf8')).toBe('second');
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(readdirSync(scratch)).toEqual(['store.json']);
});

test('a durable write that cannot rename removes its temporary file and throws', () => {
  const path = join(scratch, 'store.json');
  mkdirSync(join(path, 'inside'), { recursive: true });
  expect(() => writeFileDurably(path, 'text', process.platform)).toThrow();
  expect(readdirSync(scratch)).toEqual(['store.json']);
});
