import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { readCaptureScope, writeCaptureScope } from './capture-scope.js';

const platform = process.platform;
let folder = '';
let path = '';
const scope = { files: ['~/.zshrc', '~/.gitconfig'], workspaceRoot: '~/work' };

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

test('a file that is not JSON or not a scope is never given, with a warning', () => {
  writeFileSync(path, 'not json');
  expect(readCaptureScope(path).scope).toBeUndefined();
  expect(readCaptureScope(path).warning).toContain(path);
  writeFileSync(path, JSON.stringify({ files: 'no', workspaceRoot: '~/w' }));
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

test('a write that fails throws, leaving the old file', () => {
  writeCaptureScope(path, scope, platform);
  chmodSync(folder, 0o500);
  expect(() => {
    writeCaptureScope(path, { files: [], workspaceRoot: '~/other' }, platform);
  }).toThrow();
  chmodSync(folder, 0o700);
  expect(readCaptureScope(path)).toEqual({ scope });
});
