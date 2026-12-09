import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { entries, isDir, onDisk } from './files.js';

test('a home reached through a link gives the same home-relative text as the real home', async () => {
  // As on macOS, where a home under /var is reached through the /var -> /private/var link.
  const scratch = makeScratchDirectory('on-disk');
  const realHome = join(scratch, 'real-home');
  const linkedHome = join(scratch, 'linked-home');
  mkdirSync(join(realHome, '.agents', 'skills', 'foo'), { recursive: true });
  symlinkSync(realHome, linkedHome);

  const executor = scriptedExecutor(linkedHome);
  expect(await onDisk(executor, join(realHome, '.agents', 'skills', 'foo'))).toBe(
    '~/.agents/skills/foo',
  );
  expect(await onDisk(executor, '~/.agents/skills/foo')).toBe('~/.agents/skills/foo');
});

test('a link that cannot be followed is not a folder, so the entries beside it are still listed', async () => {
  const home = makeScratchDirectory('is-dir');
  const locked = join(home, 'locked');
  mkdirSync(join(locked, 'proj'), { recursive: true });
  mkdirSync(join(home, 'code', 'ok'), { recursive: true });
  symlinkSync(join(locked, 'proj'), join(home, 'code', 'elsewhere'));
  symlinkSync('loop', join(home, 'code', 'loop'));
  chmodSync(locked, 0o000);
  try {
    const executor = scriptedExecutor(home);
    expect(await isDir(executor, '~/code/elsewhere')).toBe(false);
    expect(await isDir(executor, '~/code/loop')).toBe(false);
    expect(await isDir(executor, '~/code/ok')).toBe(true);
    expect(await entries(executor, '~/code')).toEqual(['elsewhere', 'loop', 'ok']);
  } finally {
    chmodSync(locked, 0o755);
  }
});
