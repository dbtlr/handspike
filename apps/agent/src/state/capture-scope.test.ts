import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { holdCaptureScope, readCaptureScope, writeCaptureScope } from './capture-scope.js';

const platform = process.platform;
let folder = '';
let path = '';
const scope = { files: ['~/.zshrc', '~/.gitconfig'] };

beforeEach(() => {
  folder = makeScratchDirectory('agent-capture-scope');
  path = join(folder, 'capture-scope.json');
});

afterEach(() => {
  chmodSync(folder, 0o700);
});

test('a scope written reads back, in a file only its owner reads', () => {
  writeCaptureScope(path, scope, platform);
  expect(readCaptureScope(path)).toEqual({ scope });
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a missing file is a scope never given, without a warning', () => {
  expect(readCaptureScope(path)).toEqual({});
});

test('a capture scope file that is a link or not a regular file is never given, with a warning', () => {
  const real = join(folder, 'real.json');
  writeCaptureScope(real, scope, platform);
  symlinkSync(real, path);
  expect(readCaptureScope(path).scope).toBeUndefined();
  expect(readCaptureScope(path).warning).toContain(path);
  const asFolder = join(folder, 'folder-scope.json');
  mkdirSync(asFolder);
  expect(readCaptureScope(asFolder).scope).toBeUndefined();
  expect(readCaptureScope(asFolder).warning).toContain('not a file');
});

test('a file that is not JSON or not a scope is never given, with a warning', () => {
  writeFileSync(path, 'not json');
  expect(readCaptureScope(path).scope).toBeUndefined();
  expect(readCaptureScope(path).warning).toContain(path);
  writeFileSync(path, JSON.stringify({ files: 'no' }));
  expect(readCaptureScope(path).scope).toBeUndefined();
  expect(readCaptureScope(path).warning).toContain(path);
});

test('a path that is a folder is never given, with a warning', () => {
  mkdirSync(path);
  expect(readCaptureScope(path).scope).toBeUndefined();
  expect(readCaptureScope(path).warning).toContain(path);
});

test('a key the reader does not know is ignored, and a write leaves it out', () => {
  writeFileSync(path, JSON.stringify({ ...scope, later: 1 }));
  expect(readCaptureScope(path)).toEqual({ scope });
  writeCaptureScope(path, scope, platform);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(scope);
});

test('a file an earlier Agent wrote with a workspace root reads as its files, and the next write drops the root', () => {
  writeFileSync(path, JSON.stringify({ ...scope, workspaceRoot: '~/work' }));
  const holder = holdCaptureScope({ path, platform, warn: () => {} });
  expect(holder.current()).toEqual(scope);
  expect(holder.adopt({ files: ['~/.zshrc'] })).toBe(true);
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ files: ['~/.zshrc'] });
});

test('a write that fails throws, leaving the old file', () => {
  writeCaptureScope(path, scope, platform);
  chmodSync(folder, 0o500);
  expect(() => {
    writeCaptureScope(path, { files: [] }, platform);
  }).toThrow();
  chmodSync(folder, 0o700);
  expect(readCaptureScope(path)).toEqual({ scope });
});

test('a holder loads the kept scope, adopts a different one, and keeps it in memory when the write fails', () => {
  writeCaptureScope(path, scope, platform);
  const warnings: string[] = [];
  const holder = holdCaptureScope({ path, platform, warn: (message) => warnings.push(message) });
  expect(holder.current()).toEqual(scope);
  expect(holder.adopt({ files: [...scope.files] })).toBe(false);
  const other = { files: [] };
  expect(holder.adopt(other)).toBe(true);
  expect(readCaptureScope(path)).toEqual({ scope: other });
  chmodSync(folder, 0o500);
  const last = { files: ['~/a'] };
  expect(holder.adopt(last)).toBe(true);
  chmodSync(folder, 0o700);
  expect(holder.current()).toEqual(last);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(path);
  expect(readCaptureScope(path)).toEqual({ scope: other });
});

test('a holder over a file it cannot use warns and holds none', () => {
  writeFileSync(path, 'not json');
  const warnings: string[] = [];
  const holder = holdCaptureScope({ path, platform, warn: (message) => warnings.push(message) });
  expect(holder.current()).toBeUndefined();
  expect(warnings).toHaveLength(1);
});
