import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { exchangeError, names } from './exchange.js';

// These run the machine's own exchange, on the volume that holds the checkout.

const make = {
  file: (path: string, text: string) => writeFileSync(path, text),
  link: (path: string, text: string) => symlinkSync(`/none/${text}`, path),
};
const read = (path: string) =>
  lstatSync(path).isSymbolicLink() ? `link ${readlinkSync(path)}` : readFileSync(path, 'utf8');

test.each([
  ['file', 'file'],
  ['link', 'file'],
  ['file', 'link'],
  ['link', 'link'],
] as const)('a staged %s and a %s at the path exchange their names', (staged, at) => {
  const home = makeScratchDirectory('exchange');
  // A name outside ASCII, and one longer than most, reach the C library whole.
  const [one, other] = [join(home, `josé-${'n'.repeat(180)}`), join(home, 'folder/path')];
  mkdirSync(join(home, 'folder'));
  make[staged](one, 'staged');
  make[at](other, 'there');
  const before = [read(one), read(other)];
  const entries = [lstatSync(one).ino, lstatSync(other).ino];
  names.exchange(one, other);
  expect([read(other), read(one)]).toEqual(before);
  expect([lstatSync(other).ino, lstatSync(one).ino]).toEqual(entries);
});

test('with nothing at one of the names, it says so and changes neither', () => {
  const home = makeScratchDirectory('exchange');
  writeFileSync(join(home, 'one'), 'one');
  for (const [staged, path] of [
    ['one', 'none'],
    ['none', 'one'],
  ] as const) {
    expect(() => names.exchange(join(home, staged), join(home, path))).toThrow(
      expect.objectContaining({ code: 'ENOENT' }),
    );
  }
  expect(readdirSync(home)).toEqual(['one']);
});

test('only a missing exchange is said to be one that no fresh plan can help', () => {
  for (const code of ['ENOTSUP', 'EINVAL', 'ENOSYS']) {
    expect(exchangeError(code, '/a', '/b').message).toMatch(/\/b cannot replace it safely/u);
  }
  expect(exchangeError('EACCES', '/a', '/b').message).toBe('EACCES: could not exchange /a and /b');
});
