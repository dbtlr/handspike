import {
  chmodSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import fs from 'node:fs/promises';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { scriptedExecutor } from './scripted.js';

/** Schedule an actual save at displacement. Every file operation still runs on disk. */
function atDisplacement(path: string, before: () => void, after?: () => void) {
  const rename = fs.rename;
  const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (from === path) {
      before();
    }
    await rename(from, to);
    if (from === path) {
      after?.();
    }
  });
  onTestFinished(() => spy.mockRestore());
}

const expected = { sha256: sha256('original'), mode: 0o640 };
function fixture() {
  const home = makeScratchDirectory('guarded');
  const path = join(home, 'file');
  const backup = join(home, 'backup');
  const save = join(home, 'save');
  writeFileSync(path, 'original');
  chmodSync(path, 0o640);
  return { path, backup, save, executor: scriptedExecutor(home) };
}

test('a save just before removal is restored with its own permissions, apart from the backup', async () => {
  const { path, backup, save, executor } = fixture();
  writeFileSync(save, 'replacement', { mode: 0o600 });
  atDisplacement(path, () => renameSync(save, path));
  await expect(executor.guardedChange(path, expected, null, backup)).rejects.toThrow('plan again');
  expect(readFileSync(path, 'utf8')).toBe('replacement');
  expect(lstatSync(path).mode & 0o777).toBe(0o600);
  expect(readFileSync(backup, 'utf8')).toBe('original');
  expect(lstatSync(backup).mode & 0o777).toBe(0o640);
});

test('a dangling link saved just before a file conversion is restored with its raw target', async () => {
  const { path, backup, save, executor } = fixture();
  symlinkSync('../missing', save);
  atDisplacement(path, () => renameSync(save, path));
  await expect(executor.guardedChange(path, expected, { target: '/new' }, backup)).rejects.toThrow(
    'plan again',
  );
  expect(readlinkSync(path)).toBe('../missing');
  expect(readFileSync(backup, 'utf8')).toBe('original');
});

async function recoveryPath(work: Promise<void>): Promise<string> {
  const error = await work.catch((failure: Error) => failure);
  expect(error).toMatchObject({ code: 'ECHANGED', message: expect.stringContaining('plan again') });
  const saved = /recovery path: ([^;]+)/.exec(String(error))?.[1];
  expect(saved).toBeDefined();
  return saved!;
}

test.each(['link', 'file'])(
  'a second save racing recovery keeps the displaced %s at the reported path',
  async (kind) => {
    const { path, backup, save, executor } = fixture();
    if (kind === 'link') {
      symlinkSync('../missing', save);
    } else {
      writeFileSync(save, 'first save', { mode: 0o600 });
    }
    atDisplacement(path, () => renameSync(save, path));
    // Race the actual publication, after any vacancy checks a restorer might make.
    const secondSave = (to: unknown) => {
      if (to === path) {
        writeFileSync(path, 'second save');
      }
    };
    const { link, symlink } = fs;
    const hard = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      secondSave(to);
      return link(from, to);
    });
    const symbolic = vi.spyOn(fs, 'symlink').mockImplementation(async (target, to, type) => {
      secondSave(to);
      return symlink(target, to, type);
    });
    onTestFinished(() => {
      hard.mockRestore();
      symbolic.mockRestore();
    });
    const saved = await recoveryPath(
      executor.guardedChange(path, expected, { content: 'planned', mode: 0o644 }, backup),
    );
    expect(readFileSync(path, 'utf8')).toBe('second save');
    expect(readFileSync(backup, 'utf8')).toBe('original');
    if (kind === 'link') {
      expect(readlinkSync(saved)).toBe('../missing');
    } else {
      expect(readFileSync(saved, 'utf8')).toBe('first save');
      expect(lstatSync(saved).mode & 0o777).toBe(0o600);
    }
  },
);

test.each([null, { target: '/target' }, { content: 'next', mode: 0o600 }])(
  'a save in the gap is never overwritten or removed by %j',
  async (next) => {
    const { path, backup, executor } = fixture();
    atDisplacement(
      path,
      () => {},
      () => writeFileSync(path, 'save in gap'),
    );
    const saved = await recoveryPath(executor.guardedChange(path, expected, next, backup));
    expect(readFileSync(path, 'utf8')).toBe('save in gap');
    expect(readFileSync(saved, 'utf8')).toBe('original');
    expect(readFileSync(backup, 'utf8')).toBe('original');
  },
);

test('when the expected file vanishes just before displacement the caller must replan', async () => {
  const { path, backup, save, executor } = fixture();
  atDisplacement(path, () => renameSync(path, save));
  await expect(
    executor.guardedChange(path, expected, { target: '/new' }, backup),
  ).rejects.toMatchObject({ code: 'ECHANGED', message: expect.stringContaining('plan again') });
  expect(readFileSync(backup, 'utf8')).toBe('original');
  expect(readFileSync(save, 'utf8')).toBe('original');
  expect(await executor.stat(path)).toBeNull();
});
