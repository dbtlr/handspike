import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { describe, expect, test } from 'vite-plus/test';

import { readText, resolvePath } from './executor.js';
import type { Executor } from './executor.js';
import { createLocalExecutor, localExecutor } from './local.js';
import { scriptedExecutor } from './scripted.js';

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
  // Not join, which would apply a `..` as text before the filesystem sees it.
  const at = (path: string) => `${home}/${path}`;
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

describe('the local executor', () => {
  test('a path with nothing at it reads, stats, and lists as null', async () => {
    const { executor, at } = local();
    expect(await executor.readFile(at('none'))).toBeNull();
    expect(await executor.stat(at('none'))).toBeNull();
    expect(await executor.list(at('none'))).toBeNull();
  });

  test('reading a folder and listing a file reject', async () => {
    const s = local();
    s.file('dir/a.txt', 'a');
    await expect(s.executor.readFile(s.at('dir'))).rejects.toThrow();
    await expect(s.executor.list(s.at('dir/a.txt'))).rejects.toThrow();
  });

  test('a write creates parents, sets the mode, and replaces the content', async () => {
    const s = local();
    await s.executor.writeFile(s.at('a/b/c.txt'), 'one', 0o600);
    await s.executor.writeFile(s.at('a/b/c.txt'), new TextEncoder().encode('two'), 0o755);
    expect(await readText(s.executor, s.at('a/b/c.txt'))).toBe('two');
    expect((await s.executor.stat(s.at('a/b/c.txt')))?.mode).toBe(0o755);
    expect(await s.executor.list(s.at('a/b'))).toEqual(['c.txt']);
  });

  test('a write replaces a link rather than following it', async () => {
    const s = local();
    s.file('real.txt', 'real');
    s.link('link.txt', s.at('real.txt'));
    await s.executor.writeFile(s.at('link.txt'), 'new', 0o644);
    expect(await readText(s.executor, s.at('real.txt'))).toBe('real');
    expect((await s.executor.stat(s.at('link.txt')))?.type).toBe('file');
  });

  test('stat reports a link without following it, and a read follows it', async () => {
    const s = local();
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
    const s = local();
    s.file('d/b', '');
    s.file('d/a', '');
    s.file('d/c/inner', '');
    expect(await s.executor.list(s.at('d'))).toEqual(['a', 'b', 'c']);
  });

  test('a copy is recursive, keeps links as links, and creates parents', async () => {
    const s = local();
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
    const s = local();
    s.file('a.txt', 'new');
    s.file('b.txt', 'old');
    await s.executor.copy(s.at('a.txt'), s.at('b.txt'));
    expect(await readText(s.executor, s.at('b.txt'))).toBe('new');
  });

  test('a move removes the target first, then puts the source in its place', async () => {
    const s = local();
    s.file('staged/new.txt', 'new');
    s.file('live/old.txt', 'old');
    await s.executor.move(s.at('staged'), s.at('live'));
    expect(await s.executor.list(s.at('live'))).toEqual(['new.txt']);
    expect(await s.executor.stat(s.at('staged'))).toBeNull();
  });

  test('removing a link leaves its target, and removing nothing does nothing', async () => {
    const s = local();
    s.file('real/keep.txt', 'keep');
    s.link('ln', s.at('real'));
    await s.executor.remove(s.at('ln'));
    expect(await s.executor.stat(s.at('ln'))).toBeNull();
    expect(await readText(s.executor, s.at('real/keep.txt'))).toBe('keep');
    await s.executor.remove(s.at('missing'));
    await s.executor.remove(s.at('real'));
    expect(await s.executor.stat(s.at('real'))).toBeNull();
  });

  test('a path under a file reads and stats as null, and lists as null', async () => {
    const s = local();
    s.file('a.txt', 'a');
    expect(await s.executor.readFile(s.at('a.txt/inner'))).toBeNull();
    expect(await s.executor.stat(s.at('a.txt/inner'))).toBeNull();
    expect(await s.executor.list(s.at('a.txt/inner'))).toBeNull();
  });

  test('a write over a folder rejects and leaves no temporary file', async () => {
    const s = local();
    s.file('dir/inner.txt', '');
    await expect(s.executor.writeFile(s.at('dir'), 'x', 0o644)).rejects.toThrow();
    expect(await s.executor.list(s.at(''))).toEqual(['dir']);
    expect(await s.executor.list(s.at('dir'))).toEqual(['inner.txt']);
  });

  test('a write under a file rejects', async () => {
    const s = local();
    s.file('a.txt', 'a');
    await expect(s.executor.writeFile(s.at('a.txt/b.txt'), 'x', 0o644)).rejects.toThrow();
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
  });

  test('a write sets a mode the umask would clear', async () => {
    const s = local();
    await s.executor.writeFile(s.at('open.txt'), 'x', 0o666);
    expect((await s.executor.stat(s.at('open.txt')))?.mode).toBe(0o666);
  });

  test('a copy onto a folder, or of a folder onto a file, rejects', async () => {
    const s = local();
    s.file('src/one.txt', '1');
    s.file('a.txt', 'a');
    s.file('live/old.txt', 'old');
    await expect(s.executor.copy(s.at('src'), s.at('live'))).rejects.toThrow();
    await expect(s.executor.copy(s.at('a.txt'), s.at('live'))).rejects.toThrow();
    await expect(s.executor.copy(s.at('src'), s.at('a.txt'))).rejects.toThrow();
    expect(await s.executor.list(s.at('live'))).toEqual(['old.txt']);
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
  });

  test('a copy or a move of a missing source rejects, and the move leaves the target', async () => {
    const s = local();
    s.file('live/old.txt', 'old');
    await expect(s.executor.copy(s.at('none'), s.at('out'))).rejects.toThrow();
    await expect(s.executor.move(s.at('none'), s.at('live'))).rejects.toThrow();
    expect(await s.executor.list(s.at('live'))).toEqual(['old.txt']);
  });

  test('a move into a missing folder rejects', async () => {
    const s = local();
    s.file('a.txt', 'a');
    await expect(s.executor.move(s.at('a.txt'), s.at('missing/a.txt'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
  });

  test('a relative link target resolves against the link folder, through ../', async () => {
    const s = local();
    s.file('real/a.txt', 'a');
    s.link('links/a.txt', '../real/./a.txt');
    expect(await readText(s.executor, s.at('links/a.txt'))).toBe('a');
  });

  test('a linked folder in the middle of a path is followed', async () => {
    const s = local();
    s.file('real/sub/a.txt', 'a');
    s.link('ln', s.at('real'));
    expect(await readText(s.executor, s.at('ln/sub/a.txt'))).toBe('a');
    expect(await s.executor.list(s.at('ln/sub'))).toEqual(['a.txt']);
    expect((await s.executor.stat(s.at('ln/sub/a.txt')))?.type).toBe('file');
    await s.executor.writeFile(s.at('ln/sub/b.txt'), 'b', 0o644);
    expect(await readText(s.executor, s.at('real/sub/b.txt'))).toBe('b');
    expect((await s.executor.stat(s.at('ln')))?.type).toBe('symlink');
  });

  test('a following stat resolves a relative link from the folder it really sits in', async () => {
    const s = local();
    s.link('cfg', 'dotfiles/config');
    s.link('dotfiles/config/app/token', '../../secrets/token');
    await s.executor.writeFile(s.at('dotfiles/secrets/token'), 'real', 0o600);
    await s.executor.writeFile(s.at('secrets/token'), 'decoy', 0o644);
    expect(await s.executor.stat(s.at('cfg/app/token'), { follow: true })).toEqual({
      type: 'file',
      mode: 0o600,
      linkTarget: null,
    });
    expect((await s.executor.stat(s.at('cfg'), { follow: false }))?.type).toBe('symlink');
    s.link('dangling', 'missing');
    expect(await s.executor.stat(s.at('dangling'), { follow: true })).toBeNull();
  });

  test('a move of a file onto itself leaves it in place', async () => {
    const s = local();
    s.file('a.txt', 'a');
    s.link('here', s.at(''));
    await s.executor.move(s.at('a.txt'), s.at('a.txt'));
    await s.executor.move(s.at('a.txt'), s.at('here/a.txt'));
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
  });

  test('a .. after a linked folder steps out of the folder the link points at', async () => {
    const s = local();
    s.file('real/a', 'real');
    s.file('real/deep/x', '');
    s.file('a', 'decoy');
    s.link('alias', 'real/deep');
    s.link('ln', 'alias/../a');
    expect(await readText(s.executor, s.at('alias/../a'))).toBe('real');
    expect(await readText(s.executor, s.at('ln'))).toBe('real');
  });

  test('a list through a link to a path under a file is null', async () => {
    const s = local();
    s.file('a', 'a');
    s.link('b', 'a/child');
    expect(await s.executor.list(s.at('b'))).toBeNull();
  });

  test('a write or a copy through a link to a missing folder rejects and creates nothing', async () => {
    const s = local();
    s.file('src.txt', 'x');
    s.link('alias', 'missing-dir');
    await expect(s.executor.writeFile(s.at('alias/sub/out'), 'x', 0o644)).rejects.toThrow();
    await expect(s.executor.copy(s.at('src.txt'), s.at('alias/sub/out'))).rejects.toThrow();
    expect(await s.executor.stat(s.at('missing-dir'))).toBeNull();
  });

  test('a move onto an ancestor of its source, or into the source, rejects and keeps both', async () => {
    const s = local();
    s.file('p/c/inner.txt', 'inner');
    s.file('p/keep.txt', 'keep');
    s.link('alias', s.at('p'));
    await expect(s.executor.move(s.at('p/c'), s.at('p'))).rejects.toThrow();
    await expect(s.executor.move(s.at('alias/c'), s.at('p'))).rejects.toThrow();
    await expect(s.executor.move(s.at('p'), s.at('p/c'))).rejects.toThrow();
    await expect(s.executor.move(s.at('p'), s.at('alias/c/new'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('p/c/inner.txt'))).toBe('inner');
    expect(await readText(s.executor, s.at('p/keep.txt'))).toBe('keep');
    expect(await s.executor.list(s.at('p/c'))).toEqual(['inner.txt']);
  });

  test('a copy of a file onto itself, or of a folder into itself, rejects and changes nothing', async () => {
    const s = local();
    s.file('a.txt', 'a');
    s.file('src/one.txt', '1');
    await expect(s.executor.copy(s.at('a.txt'), s.at('a.txt'))).rejects.toThrow();
    await expect(s.executor.copy(s.at('src'), s.at('src/copy'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
    expect(await s.executor.list(s.at('src'))).toEqual(['one.txt']);
  });

  test('a move between folders rejects and leaves both paths', async () => {
    const s = local();
    s.file('a/source.txt', 'source');
    s.file('b/target.txt', 'target');
    await expect(s.executor.move(s.at('a/source.txt'), s.at('b/target.txt'))).rejects.toThrow();
    await expect(s.executor.move(s.at('a/source.txt'), s.at('b/new.txt'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('a/source.txt'))).toBe('source');
    expect(await readText(s.executor, s.at('b/target.txt'))).toBe('target');
    expect(await s.executor.list(s.at('b'))).toEqual(['target.txt']);
  });

  test('a move out of a folder onto a name that differs only in case rejects and keeps both', async () => {
    const s = local();
    s.file('Parent/child/keep.txt', 'keep');
    await expect(s.executor.move(s.at('Parent/child'), s.at('parent'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('Parent/child/keep.txt'))).toBe('keep');
  });

  test('a move out of a linked folder onto the folder that holds the link rejects and keeps it', async () => {
    const s = local();
    s.file('actual/source/a.txt', 'a');
    s.file('target/only-copy', 'only');
    s.link('target/alias', '../actual');
    await expect(s.executor.move(s.at('target/alias/source'), s.at('target'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('target/only-copy'))).toBe('only');
    expect(await readText(s.executor, s.at('actual/source/a.txt'))).toBe('a');
  });

  test('a move whose path ends in . or .. is judged by the folder it names', async () => {
    const s = local();
    s.file('F/x/y', 'y');
    s.file('F/keep', 'keep');
    s.file('F/a/b', 'b');
    await expect(s.executor.move(s.at('F/x/y'), s.at('F/x/..'))).rejects.toThrow();
    await expect(s.executor.move(s.at('F/x/.'), s.at('F/x/y'))).rejects.toThrow();
    await expect(s.executor.move(s.at('F/a/..'), s.at('F/a/b'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('F/x/y'))).toBe('y');
    expect(await readText(s.executor, s.at('F/keep'))).toBe('keep');
    expect(await readText(s.executor, s.at('F/a/b'))).toBe('b');
  });

  test('a move or copy through a link and then .. acts on what the filesystem names', async () => {
    const s = local();
    s.file('a/x', 'a-x');
    s.file('a/y', 'precious');
    s.file('deep/x', 'deep-x');
    s.file('deep/y', 'deep-y');
    s.file('deep/inner/.keep', '');
    s.link('a/L', '../deep/inner');
    await s.executor.copy(s.at('a/L/../x'), s.at('a/L/../y'));
    expect(await readText(s.executor, s.at('deep/y'))).toBe('deep-x');
    expect(await readText(s.executor, s.at('a/y'))).toBe('precious');
    await s.executor.move(s.at('a/L/../x'), s.at('a/L/../moved'));
    expect(await s.executor.list(s.at('deep'))).toEqual(['inner', 'moved', 'y']);
    expect(await s.executor.list(s.at('a'))).toEqual(['L', 'x', 'y']);
  });

  test('a copy of a folder through a link and then .. copies the folder the filesystem names', async () => {
    const s = local();
    s.file('a/skill/SKILL.md', 'unrelated');
    s.file('deep/skill/SKILL.md', 'linked');
    s.file('deep/inner/.keep', '');
    s.link('a/L', '../deep/inner');
    await s.executor.copy(s.at('a/L/../skill'), s.at('a/L/../copied'));
    expect(await readText(s.executor, s.at('deep/copied/SKILL.md'))).toBe('linked');
    expect(await s.executor.stat(s.at('a/copied'))).toBeNull();
  });

  test('a physical path resolves the folders the filesystem finds and keeps the last part unfollowed', async () => {
    const s = local();
    const real = realpathSync(s.at(''));
    s.file('deep/skill/SKILL.md', '');
    s.file('deep/inner/.keep', '');
    s.link('a/L', '../deep/inner');
    expect(await s.executor.physicalPath(s.at('a/L/../skill'))).toBe(`${real}/deep/skill`);
    expect(await s.executor.physicalPath(s.at('a/L'))).toBe(`${real}/a/L`);
    expect(await s.executor.physicalPath(s.at('a/L/'))).toBe(`${real}/a/L`);
    expect(await s.executor.physicalPath(s.at('a/L/none/more'))).toBe(
      `${real}/deep/inner/none/more`,
    );
    await expect(s.executor.physicalPath(s.at('none/../a'))).rejects.toThrow('EINVAL');
  });

  test('a copy into a folder inside its source rejects before it creates any folder', async () => {
    const s = local();
    s.file('dir/one.txt', '1');
    await expect(s.executor.copy(s.at('dir'), s.at('dir/intermediate/dest'))).rejects.toThrow();
    expect(await s.executor.list(s.at('dir'))).toEqual(['one.txt']);
  });

  test('removing a path under a file does nothing', async () => {
    const s = local();
    s.file('a.txt', 'a');
    await s.executor.remove(s.at('a.txt/inner'));
    expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
  });

  test('a text read keeps a byte order mark', async () => {
    const s = local();
    s.file('bom.txt', '\uFEFFx');
    expect(await readText(s.executor, s.at('bom.txt'))).toBe('\uFEFFx');
  });
});

describe('home-relative paths', () => {
  test('a bare ~ resolves to home, a ~/ path under it, and other paths pass through', () => {
    const executor = { home: '/home/user' };
    expect(resolvePath(executor, '~')).toBe('/home/user');
    expect(resolvePath(executor, '~/.zshrc')).toBe('/home/user/.zshrc');
    expect(resolvePath(executor, '~user/x')).toBe('~user/x');
    expect(resolvePath(executor, '/etc/x')).toBe('/etc/x');
  });

  test('a ~/ path is normalized as text, so a .. steps back past a link before it', () => {
    const executor = { home: '/home/user' };
    expect(resolvePath(executor, '~/alias/../settings.json')).toBe('/home/user/settings.json');
    expect(resolvePath(executor, '~/./a//b')).toBe('/home/user/a/b');
  });
});

describe('the scripted executor', () => {
  test('an unscripted program resolves undefined, and every call is recorded', async () => {
    const executor = scriptedExecutor(mkdtempSync(join(tmpdir(), 'handspike-scripted-')), {
      git: () => ({ code: 0, stdout: 'ok', stderr: '' }),
    });
    expect(await executor.run('git', ['status'])).toEqual({ code: 0, stdout: 'ok', stderr: '' });
    expect(await executor.run('brew', ['list'])).toBeUndefined();
    expect(executor.calls).toEqual([
      ['git', 'status'],
      ['brew', 'list'],
    ]);
  });

  test('a name that only an object inherits is not a scripted program', async () => {
    const executor = scriptedExecutor(mkdtempSync(join(tmpdir(), 'handspike-scripted-')));
    expect(await executor.run('toString', [])).toBeUndefined();
    expect(await executor.run('__proto__', [])).toBeUndefined();
    expect(await executor.run('constructor', [])).toBeUndefined();
  });
});

/** The part of Loom's host the local executor reads, spawning real programs from `/`. */
function realHost(home: string): LoomHost {
  const handle = processHandle();
  return {
    home,
    env: { PATH: '/usr/bin:/bin', KEEP: 'kept' },
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<LoomHost> as LoomHost;
}

describe("the local executor's programs", () => {
  const home = mkdtempSync(join(tmpdir(), 'handspike-run-'));
  const executor = localExecutor(realHost(home), new AbortController().signal);

  test('a program runs in the given folder', async () => {
    expect((await executor.run('/bin/pwd', ['-P'], { cwd: home }))?.stdout.trim()).toBe(
      realpathSync(home),
    );
  });

  test('a program reads the given input and reports its exit code and output', async () => {
    expect(await executor.run('/bin/cat', [], { input: 'in' })).toEqual({
      code: 0,
      stdout: 'in',
      stderr: '',
    });
    expect(await executor.run('/bin/sh', ['-c', 'echo e >&2; exit 3'])).toEqual({
      code: 3,
      stdout: '',
      stderr: 'e\n',
    });
  });

  test('a program sees the account environment, ~/.local/bin first, and the given variables', async () => {
    const env = (await executor.run('/usr/bin/env', [], { env: { EXTRA: 'x' } }))?.stdout ?? '';
    expect(env.split('\n')).toEqual(
      expect.arrayContaining(['KEEP=kept', 'EXTRA=x', `PATH=${home}/.local/bin:/usr/bin:/bin`]),
    );
  });

  test('a program that is not installed resolves undefined', async () => {
    expect(await executor.run('handspike-no-such-program', [])).toBeUndefined();
  });

  test('a program a signal ends exits with 128 plus the signal number', async () => {
    expect((await executor.run('/bin/sh', ['-c', 'kill -9 $$']))?.code).toBe(137);
  });

  test('a cancelled run ends its program and resolves with the exit code it ends with', async () => {
    const cancel = new AbortController();
    const cancellable = localExecutor(realHost(home), cancel.signal);
    const running = cancellable.run('/bin/sleep', ['30']);
    setTimeout(() => cancel.abort(), 50);
    expect((await running)?.code).toBeGreaterThan(0);
  }, 5000);
});
