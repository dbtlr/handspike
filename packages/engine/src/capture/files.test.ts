import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../executor/scripted.js';
import { entries, hashFiles, isDir, onDisk, readTree } from './files.js';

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

test('readTree records a dangling link by its link text, never as a regular file of the same bytes', async () => {
  const home = makeScratchDirectory('read-tree');
  const dangling = join(home, 'dangling');
  const regular = join(home, 'regular');
  const other = join(home, 'other');
  for (const dir of [dangling, regular, other]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), 'skill\n');
  }
  symlinkSync('missing', join(dangling, 'gone'));
  writeFileSync(join(regular, 'gone'), 'missing');
  symlinkSync('elsewhere', join(other, 'gone'));

  // Bytes shaped like the way a hash frames a link's key and text, in case a framing collides.
  const framed = join(home, 'framed');
  mkdirSync(framed);
  writeFileSync(join(framed, 'SKILL.md'), 'skill\n');
  writeFileSync(join(framed, 'gone'), 'link\0missing');

  const executor = scriptedExecutor(home);
  const hashOf = async (dir: string) => hashFiles(await readTree(executor, `~/${dir}`));
  // The capture goes on past the link, and the link is in the hash by its text.
  expect([...(await readTree(executor, '~/dangling')).keys()].toSorted()).toHaveLength(2);
  expect(await hashOf('dangling')).not.toBe(await hashOf('regular'));
  expect(await hashOf('dangling')).not.toBe(await hashOf('other'));
  expect(await hashOf('dangling')).not.toBe(await hashOf('framed'));
  const bare = join(home, 'bare');
  mkdirSync(bare);
  writeFileSync(join(bare, 'SKILL.md'), 'skill\n');
  expect(await hashOf('dangling')).not.toBe(await hashOf('bare'));
  expect(await hashOf('dangling')).toBe(await hashOf('dangling'));
});
