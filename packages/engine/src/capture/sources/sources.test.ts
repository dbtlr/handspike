import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { scriptedExecutor } from '../../executor/scripted.js';
import { sha256 } from '../files.js';
import type { CapturedOwnedFile } from '../files.js';
import { capture } from '../run.js';
import type { CaptureContext, RunResult } from '../types.js';
import { files, maxFileBytes, maxTotalBytes } from './files.js';

type Programs = Record<string, (args: readonly string[]) => RunResult>;

function context(home: string, programs: Programs = {}): CaptureContext {
  const memos = new Map<string, Promise<unknown>>();
  return {
    host: {
      name: 'box',
      os: 'darwin',
      roles: [],
      access: 'admin',
      lifecycle: 'long-lived',
      tags: [],
      grants: [],
    },
    home,
    env: { SHELL: '/bin/zsh' },
    files: [],
    executor: scriptedExecutor(home),
    signal: new AbortController().signal,
    run: async (command, args) => programs[command]?.(args),
    memo: <T>(key: string, read: () => Promise<T>) => {
      if (!memos.has(key)) {
        memos.set(key, read());
      }
      return memos.get(key) as Promise<T>;
    },
  };
}

const home = () => makeScratchDirectory('home');

test('a capture source that throws is reported as failed and the rest still run', async () => {
  const outcomes = await capture(
    [
      {
        id: 'broken',
        description: '',
        appliesTo: () => true,
        capture: () => Promise.reject(new Error('boom')),
      },
      files,
    ],
    context(home()),
  );
  expect(outcomes.map((o) => o.status)).toEqual(['failed', 'captured']);
});

test('files reads only the paths the controller names', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config', 'tmux'), { recursive: true });
  writeFileSync(join(dir, '.config', 'tmux', 'tmux.conf'), 'set -g mouse on\n');
  writeFileSync(join(dir, '.unrelated'), 'x');
  const [outcome] = await capture([files], {
    ...context(dir),
    files: ['~/.config/tmux/tmux.conf', '~/.config/starship.toml'],
  });
  const data = (outcome as { data: { files: { path: string; exists: boolean }[] } }).data;
  expect(data.files.map((f) => [f.path, f.exists])).toEqual([
    ['~/.config/tmux/tmux.conf', true],
    ['~/.config/starship.toml', false],
  ]);
});

/** What the files source records for `paths`, read through `ctx`. */
async function filesCaptured(ctx: CaptureContext, paths: string[]): Promise<CapturedOwnedFile[]> {
  const [outcome] = await capture([files], { ...ctx, files: paths });
  if (outcome?.status !== 'captured') {
    throw new Error(`the files source did not capture: ${JSON.stringify(outcome)}`);
  }
  return (outcome.data as { files: CapturedOwnedFile[] }).files;
}

test.each([
  ['plain', Buffer.from('ordinary text\n')],
  ['config.json', Buffer.from('{"password":"example"}\n')],
  ['script.fish', Buffer.from('set -gx TOKEN example\n')],
  ['binary', Buffer.from([255, 0, 128])],
] as const)(
  'files records only metadata and the hash of the original bytes of %s',
  async (name, bytes) => {
    const dir = home();
    writeFileSync(join(dir, name), bytes);
    chmodSync(join(dir, name), 0o750);
    const path = `~/${name}`;
    expect(await filesCaptured(context(dir), [path])).toEqual([
      {
        path,
        exists: true,
        size: bytes.length,
        sha256: sha256(bytes),
        mode: 0o750,
        executable: true,
      },
    ]);
  },
);

test('files records a link at a declared path as a link, and does not follow it', async () => {
  const dir = home();
  writeFileSync(join(dir, 'real.conf'), 'secret=1\n');
  symlinkSync('real.conf', join(dir, 'link.conf'));
  const [entry] = await filesCaptured(context(dir), ['~/link.conf']);
  expect(entry).toEqual({
    path: '~/link.conf',
    exists: true,
    type: 'symlink',
    linkTarget: 'real.conf',
    targetHash: sha256('real.conf'),
  });
});

test('files records a folder at a declared path as a folder, not as missing', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config', 'x.conf'), { recursive: true });
  const [entry] = await filesCaptured(context(dir), ['~/.config/x.conf']);
  expect(entry).toEqual({ path: '~/.config/x.conf', exists: true, type: 'directory' });
});

test('files hashes a file at the per-file limit and records only the size above it', async () => {
  const dir = home();
  writeFileSync(join(dir, 'big.log'), Buffer.alloc(maxFileBytes + 1, 0x61));
  writeFileSync(join(dir, 'exact.log'), Buffer.alloc(maxFileBytes, 0x61));
  const [big, exact] = await filesCaptured(context(dir), ['~/big.log', '~/exact.log']);
  expect(big).toEqual({ path: '~/big.log', exists: true, size: maxFileBytes + 1 });
  expect(exact?.size).toBe(maxFileBytes);
  expect(exact?.sha256).toBe(sha256(Buffer.alloc(maxFileBytes, 0x61)));
});

test('files counts only original bytes hashed against the total budget', async () => {
  const dir = home();
  const first = Buffer.alloc(maxFileBytes, '\n');
  const second = Buffer.alloc(maxTotalBytes - maxFileBytes - 1, 'a');
  writeFileSync(join(dir, 'a'), first);
  writeFileSync(join(dir, 'b'), second);
  writeFileSync(join(dir, 'c'), 'é');
  writeFileSync(join(dir, 'd'), 'x');
  writeFileSync(join(dir, 'e'), 'y');
  const entries = await filesCaptured(context(dir), ['~/a', '~/b', '~/c', '~/d', '~/e']);
  expect(entries.map((entry) => entry.sha256)).toEqual([
    sha256(first),
    sha256(second),
    undefined,
    sha256('x'),
    undefined,
  ]);
  expect(entries[2]).toEqual({ path: '~/c', exists: true, size: 2 });
  expect(entries[4]).toEqual({ path: '~/e', exists: true, size: 1 });
});

test('files reads only through the executor, so a scratch home differing from the host home is the only tree it sees', async () => {
  const hostHome = home();
  const executorHome = home();
  writeFileSync(join(hostHome, '.zshrc'), 'from the host home\n');
  writeFileSync(join(executorHome, '.zshrc'), 'from the executor home\n');
  const ctx = { ...context(hostHome), executor: scriptedExecutor(executorHome) };
  const [entry] = await filesCaptured(ctx, ['~/.zshrc']);
  expect(entry?.sha256).toBe(sha256('from the executor home\n'));
});

test('files refuses a declared path that holds a .. part, without reading', async () => {
  const dir = home();
  const outside = home();
  writeFileSync(join(outside, 'secret'), 'x');
  const ctx = context(dir);
  const [outcome] = await capture([files], { ...ctx, files: ['~/../secret'] });
  expect(outcome).toMatchObject({ status: 'failed' });
});

test('files records permission bits and distinguishes literal tilde link text from the expanded target', async () => {
  const dir = home();
  writeFileSync(join(dir, 'a'), 'a');
  chmodSync(join(dir, 'a'), 0o640);
  symlinkSync('~/a', join(dir, 'literal'));
  symlinkSync(join(dir, 'a'), join(dir, 'expanded'));
  expect(await filesCaptured(context(dir), ['~/a', '~/literal', '~/expanded'])).toMatchObject([
    { mode: 0o640 },
    { targetHash: sha256('~/a') },
    { targetHash: sha256(join(dir, 'a')) },
  ]);
});
