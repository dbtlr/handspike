import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { beforeAll, beforeEach, describe, expect, test } from 'vite-plus/test';

import { makeScratchDirectory, scratchRoot } from './scratch.ts';

// A folder's removal shows only after its test has finished, so each case below is a test that
// makes the folder and a later test in the same describe that checks it is gone: run the describe.
describe('a scratch folder made in a test', () => {
  let made = '';

  test('is a new, empty folder under .scratch/tests at the root of the checkout', () => {
    made = makeScratchDirectory('scratch-made');
    expect(dirname(made)).toBe(scratchRoot);
    expect(scratchRoot.endsWith(join('.scratch', 'tests'))).toBe(true);
    expect(existsSync(join(scratchRoot, '..', '..', 'packages', 'testing'))).toBe(true);
    expect(basename(made)).toMatch(/^scratch-made-.+$/);
    expect(statSync(made).isDirectory()).toBe(true);
    expect(readdirSync(made)).toEqual([]);
    writeFileSync(join(made, 'file'), 'written');
  });

  test('is removed, with what the test wrote in it, when that test finishes', () => {
    expect(made).not.toBe('');
    expect(existsSync(made)).toBe(false);
  });
});

describe('a scratch folder made in a test that fails', () => {
  let made = '';

  test.fails('is removed all the same', () => {
    made = makeScratchDirectory('scratch-failed');
    throw new Error('the test fails');
  });

  test('(checked here)', () => {
    expect(made).not.toBe('');
    expect(existsSync(made)).toBe(false);
  });
});

describe('a scratch folder made in beforeEach', () => {
  let made = '';
  let previous = '';

  beforeEach(() => {
    previous = made;
    made = makeScratchDirectory('scratch-each');
  });

  test('is there for the test', () => {
    expect(existsSync(made)).toBe(true);
  });

  test('is removed when that test finishes, and the next test has its own', () => {
    expect(previous).not.toBe('');
    expect(existsSync(previous)).toBe(false);
    expect(made).not.toBe(previous);
  });
});

describe('outside a test', () => {
  let error: unknown;

  beforeAll(() => {
    try {
      makeScratchDirectory('scratch-outside');
    } catch (caught) {
      error = caught;
    }
  });

  test('making a scratch folder throws, and makes nothing', () => {
    expect(error).toBeInstanceOf(Error);
    const madeOutside = existsSync(scratchRoot)
      ? readdirSync(scratchRoot).filter((name) => name.startsWith('scratch-outside-'))
      : [];
    expect(madeOutside).toEqual([]);
  });
});
