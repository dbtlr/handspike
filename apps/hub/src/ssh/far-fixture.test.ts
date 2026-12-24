import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';

import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { linesOf } from '@handspike/engine/executor/remote/lines.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { farFixture, farFixtureCommand } from './far-fixture.js';
import type { FarFixture } from './far-fixture.js';

// The far fixture's program run on this machine, as a session runs it on a far one, so what it
// seeds and reads can be checked against Node.js's own view of the files.

/** The fixture's command run here, with a channel over its input and output. */
function localChannel(): Channel {
  const child = Bun.spawn([...farFixtureCommand], {
    env: { PATH: '/usr/bin:/bin' },
    stderr: 'inherit',
    stdin: 'pipe',
    stdout: 'pipe',
  });
  onTestFinished(async () => {
    void child.stdin.end();
    await child.exited;
  });
  return {
    end: () => {
      void child.stdin.end();
    },
    lines: linesOf(child.stdout),
    send: (line) => {
      void child.stdin.write(`${line}\n`);
      void child.stdin.flush();
    },
  };
}

async function fixtureHere(): Promise<FarFixture> {
  return farFixture(localChannel(), makeScratchDirectory('far-fixture'));
}

/**
 * The home the account database gives this account, whatever `HOME` says: the shell looks up
 * `~<name>` there. Bun's `userInfo().homedir` follows `HOME`.
 */
function accountHome(): string {
  const { stdout } = Bun.spawnSync(['/bin/sh', '-c', 'eval "printf %s ~$(id -un)"'], {
    env: { PATH: '/usr/bin:/bin' },
  });
  return stdout.toString();
}

test("the account's home comes from the account database, and the root is a new folder that remove removes", async () => {
  const parent = makeScratchDirectory('far-fixture');
  const fixture = await farFixture(localChannel(), parent);
  expect(fixture.accountHome).toBe(accountHome());
  expect(fixture.root.startsWith(`${parent}/handspike-contract-`)).toBe(true);
  expect(fixture.home).toBe(`${fixture.root}/fixture/home`);
  expect(statSync(fixture.home).isDirectory()).toBe(true);
  expect(statSync(fixture.root).mode & 0o777).toBe(0o700);
  await fixture.remove();
  expect(existsSync(fixture.root)).toBe(false);
});

test('seeds files with any bytes, folders, links, hard links, and FIFOs, creating parents', async () => {
  const s = await fixtureHere();
  const content = 'line\nbreak é \\ $HOME * \'"';
  await s.file('a/b/odd name\n.txt', content);
  await s.file('empty', '');
  await s.dir('d/e');
  await s.link('l/to', '../a/b');
  await s.hardLink('h/twin', 'empty');
  await s.fifo('f/pipe');
  expect(readFileSync(s.at('a/b/odd name\n.txt'), 'utf8')).toBe(content);
  expect(readFileSync(s.at('empty'), 'utf8')).toBe('');
  expect(statSync(s.at('d/e')).isDirectory()).toBe(true);
  expect(readlinkSync(s.at('l/to'))).toBe('../a/b');
  expect(statSync(s.at('h/twin')).ino).toBe(statSync(s.at('empty')).ino);
  expect(lstatSync(s.at('f/pipe')).isFIFO()).toBe(true);
});

test('tells whether anything is at a path, a link that leads nowhere included', async () => {
  const s = await fixtureHere();
  await s.link('dangling', 'missing');
  expect(await s.exists('dangling')).toBe(true);
  expect(await s.exists('missing')).toBe(false);
});

test('a real path resolves links as the filesystem does', async () => {
  const s = await fixtureHere();
  await s.dir('real/inner');
  await s.link('alias', 'real');
  expect(await s.realPath(s.at('alias/inner'))).toBe(realpathSync(s.at('real/inner')));
  expect(await s.realPath(s.at(''))).toBe(realpathSync(s.home));
});

test('a snapshot names every entry under the root with what it holds', async () => {
  const s = await fixtureHere();
  await s.file('x/a\nb', 'one\ntwo');
  await s.link('x/L', 'a\nb');
  await s.dir('y');
  expect(await s.snapshot()).toEqual({
    [`${s.root}/fixture`]: 'folder',
    [`${s.root}/fixture/home`]: 'folder',
    [`${s.home}/x`]: 'folder',
    [`${s.home}/x/L`]: 'link a\nb',
    [`${s.home}/x/a\nb`]: 'file one\ntwo',
    [`${s.home}/y`]: 'folder',
  });
});

test('a request that fails rejects with its reason, and the next one is answered', async () => {
  const s = await fixtureHere();
  await s.file('a', 'a');
  await expect(s.link('a', 'b')).rejects.toThrow(/could not link: symlink .*File exists/u);
  expect(await s.exists('a')).toBe(true);
});
