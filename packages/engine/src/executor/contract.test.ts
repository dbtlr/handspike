import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vite-plus/test';

import { readText, resolvePath } from './executor.js';
import type { Executor } from './executor.js';
import { fakeExecutor } from './fake.js';
import { createLocalExecutor } from './local.js';

type Subject = {
  executor: Executor;
  /** An absolute path inside the executor's home. */
  at(path: string): string;
  /** Seeds a file, creating parents. */
  file(path: string, content: string): void;
  /** Seeds a symbolic link. */
  link(path: string, target: string): void;
};

function local(): Subject {
  const home = mkdtempSync(join(tmpdir(), 'handspike-executor-'));
  const at = (path: string) => join(home, path);
  return {
    executor: createLocalExecutor(home, async () => undefined),
    at,
    file: (path, content) => {
      mkdirSync(join(at(path), '..'), { recursive: true });
      writeFileSync(at(path), content);
    },
    link: (path, target) => {
      mkdirSync(join(at(path), '..'), { recursive: true });
      symlinkSync(target, at(path));
    },
  };
}

function fake(): Subject {
  const executor = fakeExecutor({ home: '/home/user' });
  const at = (path: string) => `/home/user/${path}`;
  return {
    executor,
    at,
    file: (path, content) => void executor.writeFile(at(path), content, 0o644),
    link: (path, target) => executor.symlink(at(path), target),
  };
}

for (const [name, make] of [
  ['local executor', local],
  ['fake executor', fake],
] as const) {
  describe(name, () => {
    test('a path with nothing at it reads, stats, and lists as null', async () => {
      const { executor, at } = make();
      expect(await executor.readFile(at('none'))).toBeNull();
      expect(await executor.stat(at('none'))).toBeNull();
      expect(await executor.list(at('none'))).toBeNull();
    });

    test('reading a folder and listing a file reject', async () => {
      const s = make();
      s.file('dir/a.txt', 'a');
      await expect(s.executor.readFile(s.at('dir'))).rejects.toThrow();
      await expect(s.executor.list(s.at('dir/a.txt'))).rejects.toThrow();
    });

    test('a write creates parents, sets the mode, and replaces the content', async () => {
      const s = make();
      await s.executor.writeFile(s.at('a/b/c.txt'), 'one', 0o600);
      await s.executor.writeFile(s.at('a/b/c.txt'), new TextEncoder().encode('two'), 0o755);
      expect(await readText(s.executor, s.at('a/b/c.txt'))).toBe('two');
      expect((await s.executor.stat(s.at('a/b/c.txt')))?.mode).toBe(0o755);
      expect(await s.executor.list(s.at('a/b'))).toEqual(['c.txt']);
    });

    test('a write replaces a link rather than following it', async () => {
      const s = make();
      s.file('real.txt', 'real');
      s.link('link.txt', s.at('real.txt'));
      await s.executor.writeFile(s.at('link.txt'), 'new', 0o644);
      expect(await readText(s.executor, s.at('real.txt'))).toBe('real');
      expect((await s.executor.stat(s.at('link.txt')))?.type).toBe('file');
    });

    test('stat reports a link without following it, and a read follows it', async () => {
      const s = make();
      s.file('real.txt', 'real');
      s.link('link.txt', s.at('real.txt'));
      expect(await s.executor.stat(s.at('link.txt'))).toMatchObject({
        type: 'symlink',
        linkTarget: s.at('real.txt'),
      });
      expect(await s.executor.stat(s.at('real.txt'))).toMatchObject({
        type: 'file',
        linkTarget: null,
      });
      s.file('folder/inner.txt', '');
      expect((await s.executor.stat(s.at('folder')))?.type).toBe('directory');
      expect(await readText(s.executor, s.at('link.txt'))).toBe('real');
    });

    test('a list is sorted and holds names, not paths', async () => {
      const s = make();
      s.file('d/b', '');
      s.file('d/a', '');
      s.file('d/c/inner', '');
      expect(await s.executor.list(s.at('d'))).toEqual(['a', 'b', 'c']);
    });

    test('a copy is recursive, keeps links as links, and creates parents', async () => {
      const s = make();
      s.file('src/one.txt', '1');
      s.file('src/sub/two.txt', '2');
      s.link('src/ln', 'one.txt');
      await s.executor.copy(s.at('src'), s.at('out/deep/copy'));
      expect(await s.executor.list(s.at('out/deep/copy'))).toEqual(['ln', 'one.txt', 'sub']);
      expect(await readText(s.executor, s.at('out/deep/copy/sub/two.txt'))).toBe('2');
      expect(await s.executor.stat(s.at('out/deep/copy/ln'))).toMatchObject({
        type: 'symlink',
        linkTarget: 'one.txt',
      });
    });

    test('a copy of a file replaces a file at the target', async () => {
      const s = make();
      s.file('a.txt', 'new');
      s.file('b.txt', 'old');
      await s.executor.copy(s.at('a.txt'), s.at('b.txt'));
      expect(await readText(s.executor, s.at('b.txt'))).toBe('new');
    });

    test('a move removes the target first, then puts the source in its place', async () => {
      const s = make();
      s.file('staged/new.txt', 'new');
      s.file('live/old.txt', 'old');
      await s.executor.move(s.at('staged'), s.at('live'));
      expect(await s.executor.list(s.at('live'))).toEqual(['new.txt']);
      expect(await s.executor.stat(s.at('staged'))).toBeNull();
    });

    test('removing a link leaves its target, and removing nothing does nothing', async () => {
      const s = make();
      s.file('real/keep.txt', 'keep');
      s.link('ln', s.at('real'));
      await s.executor.remove(s.at('ln'));
      expect(await s.executor.stat(s.at('ln'))).toBeNull();
      expect(await readText(s.executor, s.at('real/keep.txt'))).toBe('keep');
      await s.executor.remove(s.at('missing'));
      await s.executor.remove(s.at('real'));
      expect(await s.executor.stat(s.at('real'))).toBeNull();
    });
  });
}

describe('the fake executor', () => {
  test('an unscripted program resolves undefined, and every call is recorded', async () => {
    const executor = fakeExecutor({
      home: '/home/user',
      programs: { git: () => ({ code: 0, stdout: 'ok', stderr: '' }) },
    });
    expect(await executor.run('git', ['status'])).toEqual({ code: 0, stdout: 'ok', stderr: '' });
    expect(await executor.run('brew', ['list'])).toBeUndefined();
    expect(executor.calls).toEqual([
      ['git', 'status'],
      ['brew', 'list'],
    ]);
  });

  test('seeded files are readable and a ~/ path resolves against home', async () => {
    const executor = fakeExecutor({ home: '/home/user', files: { '/home/user/.zshrc': 'x' } });
    expect(await readText(executor, resolvePath(executor, '~/.zshrc'))).toBe('x');
    expect(executor.files()).toEqual({ '/home/user/.zshrc': 'x' });
  });
});
