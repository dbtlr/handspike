import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import {
  dropCheckInInterval,
  holdCheckInInterval,
  readCheckInInterval,
  writeCheckInInterval,
} from './check-in-interval.js';

const platform = process.platform;
const optionSeconds = 900;
let folder = '';
let path = '';

beforeEach(() => {
  folder = makeScratchDirectory('agent-check-in-interval');
  path = join(folder, 'check-in-interval.json');
});

afterEach(() => {
  chmodSync(folder, 0o700);
});

// A holder over `path`, and the warnings it gave.
function hold() {
  const warnings: string[] = [];
  const holder = holdCheckInInterval({
    optionSeconds,
    path,
    platform,
    warn: (message) => warnings.push(message),
  });
  return { holder, warnings };
}

test('an interval written reads back, in a file only its owner reads', () => {
  writeCheckInInterval(path, 600, platform);
  expect(readCheckInInterval(path)).toEqual({ seconds: 600 });
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ seconds: 600 });
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a missing file is an interval never given, without a warning', () => {
  expect(readCheckInInterval(path)).toEqual({});
});

test.each([
  ['not JSON', 'soon'],
  ['not an interval', JSON.stringify({ seconds: 'soon' })],
  ['an interval outside the bounds', JSON.stringify({ seconds: 5 })],
])('a file that is %s is never given, with a warning naming it', (_label, text) => {
  writeFileSync(path, text);
  const read = readCheckInInterval(path);
  expect(read.seconds).toBeUndefined();
  expect(read.warning).toContain(path);
});

test('a path that is a folder is never given, with a warning', () => {
  mkdirSync(path);
  expect(readCheckInInterval(path).seconds).toBeUndefined();
  expect(readCheckInInterval(path).warning).toContain('not a file');
});

test('a drop removes the file, and a drop of a file not there does nothing', () => {
  writeCheckInInterval(path, 600, platform);
  dropCheckInInterval(path, platform);
  expect(existsSync(path)).toBe(false);
  dropCheckInInterval(path, platform);
  expect(existsSync(path)).toBe(false);
});

test('a holder with nothing kept runs at the option, and one with an interval kept runs at it', () => {
  expect(hold().holder.current()).toBe(optionSeconds);
  writeCheckInInterval(path, 600, platform);
  expect(hold().holder.current()).toBe(600);
});

test('a holder over a file it cannot use warns and runs at the option', () => {
  writeFileSync(path, 'soon');
  const { holder, warnings } = hold();
  expect(holder.current()).toBe(optionSeconds);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(path);
});

test('a number adopted is kept and run at, and null drops it and returns to the option', () => {
  const { holder } = hold();
  expect(holder.adopt(600)).toBe(600);
  expect(holder.current()).toBe(600);
  expect(readCheckInInterval(path)).toEqual({ seconds: 600 });
  expect(holder.adopt(null)).toBe(optionSeconds);
  expect(holder.current()).toBe(optionSeconds);
  expect(existsSync(path)).toBe(false);
});

test('a number equal to the option is still kept, and null drops it', () => {
  const { holder } = hold();
  expect(holder.adopt(optionSeconds)).toBe(optionSeconds);
  expect(readCheckInInterval(path)).toEqual({ seconds: optionSeconds });
  expect(holder.adopt(null)).toBe(optionSeconds);
  expect(existsSync(path)).toBe(false);
});

test('null drops a file the holder could not use', () => {
  writeFileSync(path, 'soon');
  const { holder } = hold();
  expect(holder.adopt(null)).toBe(optionSeconds);
  expect(existsSync(path)).toBe(false);
});

test('a write that fails is a warning, and the interval is run at in memory all the same', () => {
  const { holder, warnings } = hold();
  chmodSync(folder, 0o500);
  expect(holder.adopt(600)).toBe(600);
  chmodSync(folder, 0o700);
  expect(holder.current()).toBe(600);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(path);
  expect(existsSync(path)).toBe(false);
});

test('a drop that fails is a warning, and the option is run at all the same', () => {
  writeCheckInInterval(path, 600, platform);
  const { holder, warnings } = hold();
  chmodSync(folder, 0o500);
  expect(holder.adopt(null)).toBe(optionSeconds);
  chmodSync(folder, 0o700);
  expect(holder.current()).toBe(optionSeconds);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain(path);
});
