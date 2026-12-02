import { once } from 'node:events';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { readText, resolvePath } from './executor.js';
import type { Executor, RunOptions } from './executor.js';
import { createLocalExecutor, localExecutor, storedName } from './local.js';
import { scriptedExecutor } from './scripted.js';

type Subject = {
  executor: Executor;
  /** The executor's home, two folders below the temporary folder, so a `..` lands inside it. */
  home: string;
  /** An absolute path inside the executor's home. */
  at(path: string): string;
  /** Seeds a file, creating parents. */
  file(path: string, content: string): void;
  /** Seeds a folder, creating parents. */
  dir(path: string): void;
  /** Seeds a symbolic link. */
  link(path: string, target: string): void;
  /** Every entry under the temporary folder, with what it holds, to tell that nothing changed. */
  snapshot(): Record<string, string>;
};

function local(): Subject {
  const root = makeScratchDirectory('executor');
  const home = `${root}/fixture/home`;
  mkdirSync(home, { recursive: true });
  // Not join, which would apply a `..` as text before the filesystem sees it.
  const at = (path: string) => `${home}/${path}`;
  const parentOf = (path: string) => mkdirSync(join(at(path), '..'), { recursive: true });
  return {
    executor: createLocalExecutor(home, async () => undefined),
    home,
    at,
    file: (path, content) => {
      parentOf(path);
      writeFileSync(at(path), content);
    },
    dir: (path) => mkdirSync(at(path), { recursive: true }),
    link: (path, target) => {
      parentOf(path);
      symlinkSync(target, at(path));
    },
    snapshot: () => snapshot(root),
  };
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).toSorted()) {
      const path = `${folder}/${name}`;
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        out[path] = `link ${readlinkSync(path)}`;
      } else if (info.isDirectory()) {
        out[path] = 'folder';
        walk(path);
      } else {
        out[path] = `file ${readFileSync(path, 'utf8')}`;
      }
    }
  };
  walk(root);
  return out;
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
    s.file('w/staged/new.txt', 'new');
    s.file('w/live/old.txt', 'old');
    await s.executor.move(s.at('w/staged'), s.at('w/live'));
    expect(await s.executor.list(s.at('w/live'))).toEqual(['new.txt']);
    expect(await s.executor.stat(s.at('w/staged'))).toBeNull();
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

  test('a write over a folder rejects with its own error and leaves no temporary file', async () => {
    const s = local();
    s.file('w/dir/inner.txt', '');
    await expect(s.executor.writeFile(s.at('w/dir'), 'x', 0o644)).rejects.toMatchObject({
      code: 'EISDIR',
    });
    expect(await s.executor.list(s.at('w'))).toEqual(['dir']);
    expect(await s.executor.list(s.at('w/dir'))).toEqual(['inner.txt']);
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

  test('a link or a . in the middle of a path is followed', async () => {
    const s = local();
    s.file('x/D/k', 'k');
    s.link('x/L', 'D');
    expect(await readText(s.executor, s.at('x/L/./k'))).toBe('k');
    expect(await readText(s.executor, s.at('x/L/k'))).toBe('k');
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
    s.file('w/a.txt', 'a');
    s.link('w/here', '.');
    await s.executor.move(s.at('w/a.txt'), s.at('w/a.txt'));
    await s.executor.move(s.at('w/a.txt'), s.at('w/here/a.txt'));
    expect(await readText(s.executor, s.at('w/a.txt'))).toBe('a');
  });

  test('a link whose target holds .. is followed as the filesystem resolves it', async () => {
    const s = local();
    s.file('real/a', 'real');
    s.file('real/deep/x', '');
    s.file('a', 'decoy');
    s.link('alias', 'real/deep');
    s.link('ln', 'alias/../a');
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
    s.file('w/Parent/child/keep.txt', 'keep');
    await expect(s.executor.move(s.at('w/Parent/child'), s.at('w/parent'))).rejects.toThrow();
    expect(await readText(s.executor, s.at('w/Parent/child/keep.txt'))).toBe('keep');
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

  test('a move whose source path runs through a link inside the target folder moves the source in', async () => {
    const s = local();
    s.file('w/x/src', 'src');
    s.file('w/x/D/d', 'd');
    s.link('w/x/D/up', '..');
    s.file('w/x/keep', 'keep');
    s.file('w/outside', 'outside');
    await s.executor.move(s.at('w/x/D/up/src'), s.at('w/x/D'));
    expect(await readText(s.executor, s.at('w/x/D'))).toBe('src');
    expect(await s.executor.list(s.at('w/x'))).toEqual(['D', 'keep']);
    expect(await readText(s.executor, s.at('w/x/keep'))).toBe('keep');
    expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
  });

  test('a copy and a move whose paths end in . act on the names before it', async () => {
    const s = local();
    s.file('w/x/a', 'a');
    s.file('w/x/keep', 'keep');
    await s.executor.copy(s.at('w/x/a/.'), s.at('w/x/b/.'));
    expect(await readText(s.executor, s.at('w/x/b'))).toBe('a');
    await s.executor.move(s.at('w/x/b/.'), s.at('w/x/c/.'));
    expect(await readText(s.executor, s.at('w/x/c'))).toBe('a');
    expect(await s.executor.list(s.at('w/x'))).toEqual(['a', 'c', 'keep']);
  });

  test('a move whose target path runs through a link inside the target folder replaces the folder', async () => {
    const s = local();
    s.file('w/x/src', 'src');
    s.file('w/x/D/d', 'd');
    s.link('w/x/D/up', '..');
    s.file('w/x/keep', 'keep');
    s.file('w/outside', 'outside');
    await s.executor.move(s.at('w/x/src'), s.at('w/x/D/up/D'));
    expect(await readText(s.executor, s.at('w/x/D'))).toBe('src');
    expect(await s.executor.list(s.at('w/x'))).toEqual(['D', 'keep']);
    expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
  });

  test('a move whose target path runs through the target, a link to its own folder, replaces the link', async () => {
    const s = local();
    s.file('w/x/src', 'src');
    s.link('w/x/A', '.');
    s.file('w/x/keep', 'keep');
    s.file('w/outside', 'outside');
    await s.executor.move(s.at('w/x/src'), s.at('w/x/A/A'));
    expect(await readText(s.executor, s.at('w/x/A'))).toBe('src');
    expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'keep']);
    expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
  });

  test('a removal whose path runs through a link inside the folder it names removes the folder whole', async () => {
    const s = local();
    s.file('w/x/D/d', 'd');
    s.link('w/x/D/up', '..');
    s.file('w/x/keep', 'keep');
    s.file('w/outside', 'outside');
    await s.executor.remove(s.at('w/x/D/up/D'));
    expect(await s.executor.list(s.at('w/x'))).toEqual(['keep']);
    expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
  });

  test('a move whose source path runs through the target, a link to its own folder, moves the source in', async () => {
    const s = local();
    s.file('w/x/E/e', 'e');
    s.link('w/x/A', '.');
    s.file('w/x/keep', 'keep');
    s.file('w/outside', 'outside');
    await s.executor.move(s.at('w/x/A/E'), s.at('w/x/A'));
    expect((await s.executor.stat(s.at('w/x/A')))?.type).toBe('directory');
    expect(await readText(s.executor, s.at('w/x/A/e'))).toBe('e');
    expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'keep']);
    expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
  });

  test('a physical path resolves the folders the filesystem finds and keeps the last part unfollowed', async () => {
    const s = local();
    const real = realpathSync(s.at(''));
    s.file('deep/skill/SKILL.md', '');
    s.file('deep/inner/.keep', '');
    s.link('a/L', '../deep/inner');
    expect(await s.executor.physicalPath(s.at('a/L/skill'))).toBe(`${real}/deep/inner/skill`);
    expect(await s.executor.physicalPath(s.at('a/L'))).toBe(`${real}/a/L`);
    expect(await s.executor.physicalPath(s.at('a/L/'))).toBe(`${real}/a/L`);
    expect(await s.executor.physicalPath(s.at('a/L/none/more'))).toBe(
      `${real}/deep/inner/none/more`,
    );
  });

  test('a physical path that follows names a link at the last part as what it leads to', async () => {
    const s = local();
    const real = realpathSync(s.at(''));
    s.file('x/D/k', 'k');
    s.link('x/L', 'D');
    s.link('x/M', 'L');
    expect(await s.executor.physicalPath(s.at('x/L'), { follow: true })).toBe(`${real}/x/D`);
    expect(await s.executor.physicalPath(s.at('x/M/'), { follow: true })).toBe(`${real}/x/D`);
    expect(await s.executor.physicalPath(s.at('x/D/k'), { follow: true })).toBe(`${real}/x/D/k`);
  });

  test('a physical path names a link that leads to nothing as the link, with and without follow', async () => {
    const s = local();
    const real = realpathSync(s.at(''));
    s.link('x/LN', 'missing');
    expect(await s.executor.physicalPath(s.at('x/LN'))).toBe(`${real}/x/LN`);
    expect(await s.executor.physicalPath(s.at('x/LN'), { follow: true })).toBe(`${real}/x/LN`);
  });

  test('a physical path rejects a loop among the links on the way', async () => {
    const s = local();
    s.link('x/LS', 'LS');
    await expect(s.executor.physicalPath(s.at('x/LS/k'))).rejects.toThrow();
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

/** Links to a folder in every form the catalog lists: relative, absolute, a chain, elsewhere. */
const folderLinks: [string, (s: Subject) => void][] = [
  ['a relative link', (s) => s.link('x/L', 'D')],
  ['an absolute link', (s) => s.link('x/L', s.at('x/D'))],
  [
    'a chain of links',
    (s) => {
      s.link('x/M', 'D');
      s.link('x/L', 'M');
    },
  ],
  ['a link into another folder', (s) => s.link('x/L', '../other/D')],
];

function withFolderLink(add: (s: Subject) => void): Subject {
  const s = local();
  s.file('x/D/k', 'k');
  s.file('other/D/k', 'k');
  add(s);
  return s;
}

describe('a trailing slash names the last part as written', () => {
  test.each(folderLinks)('stat of x/L/ and x/L//, with %s, says symlink', async (_, add) => {
    const s = withFolderLink(add);
    expect((await s.executor.stat(s.at('x/L/')))?.type).toBe('symlink');
    expect((await s.executor.stat(s.at('x/L//')))?.type).toBe('symlink');
  });

  test.each(folderLinks)('list of x/L/, with %s, follows the link', async (_, add) => {
    const s = withFolderLink(add);
    expect(await s.executor.list(s.at('x/L/'))).toEqual(['k']);
  });

  test.each(folderLinks)('physicalPath of x/L/, with %s, names the link', async (_, add) => {
    const s = withFolderLink(add);
    expect(await s.executor.physicalPath(s.at('x/L/'))).toBe(`${realpathSync(s.at('x'))}/L`);
  });

  test.each(folderLinks)(
    'remove of x/L/, with %s, removes the link and leaves the folder',
    async (_, add) => {
      const s = withFolderLink(add);
      await s.executor.remove(s.at('x/L/'));
      expect(await s.executor.stat(s.at('x/L'))).toBeNull();
      expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
      expect(await readText(s.executor, s.at('other/D/k'))).toBe('k');
    },
  );

  test.each(['.', '..'])(
    'remove of x/L/, L a link to %s, removes only the link',
    async (target) => {
      const s = local();
      s.file('w/x/sibling', 's');
      s.file('w/keep', 'keep');
      s.link('w/x/L', target);
      await s.executor.remove(s.at('w/x/L/'));
      expect(await s.executor.list(s.at('w/x'))).toEqual(['sibling']);
      expect(await s.executor.list(s.at('w'))).toEqual(['keep', 'x']);
    },
  );

  test('x/F/ and x/LF/ read the bytes and stat as file and symlink', async () => {
    const s = local();
    s.file('x/F', 'F');
    s.link('x/LF', 'F');
    expect(await readText(s.executor, s.at('x/F/'))).toBe('F');
    expect(await readText(s.executor, s.at('x/LF/'))).toBe('F');
    expect((await s.executor.stat(s.at('x/F/')))?.type).toBe('file');
    expect((await s.executor.stat(s.at('x/LF/')))?.type).toBe('symlink');
  });

  test('a list of x/F/ or x/LF/ rejects as for x/F', async () => {
    const s = local();
    s.file('x/F', 'F');
    s.link('x/LF', 'F');
    await expect(s.executor.list(s.at('x/F/'))).rejects.toThrow();
    await expect(s.executor.list(s.at('x/LF/'))).rejects.toThrow();
  });

  test('a write to x/F/ replaces the file, and one to x/LF/ replaces the link', async () => {
    const s = local();
    s.file('x/F', 'F');
    s.file('x/G', 'G');
    s.link('x/LF', 'G');
    await s.executor.writeFile(s.at('x/F/'), 'new F', 0o644);
    await s.executor.writeFile(s.at('x/LF/'), 'new LF', 0o644);
    expect(await readText(s.executor, s.at('x/F'))).toBe('new F');
    expect((await s.executor.stat(s.at('x/LF')))?.type).toBe('file');
    expect(await readText(s.executor, s.at('x/G'))).toBe('G');
  });

  test('a remove of x/F/ or x/LF/ removes it', async () => {
    const s = local();
    s.file('x/F', 'F');
    s.file('x/G', 'G');
    s.link('x/LF', 'G');
    await s.executor.remove(s.at('x/F/'));
    await s.executor.remove(s.at('x/LF/'));
    expect(await s.executor.list(s.at('x'))).toEqual(['G']);
  });

  test('a move onto x/E/, a plain folder, replaces it', async () => {
    const s = local();
    s.file('x/y', 'y');
    s.file('x/E/e', 'e');
    await s.executor.move(s.at('x/y'), s.at('x/E/'));
    expect(await readText(s.executor, s.at('x/E'))).toBe('y');
    expect(await s.executor.list(s.at('x'))).toEqual(['E']);
  });

  test.each(['D', '../other/D'])(
    'a move of a file onto x/L/, L a link to %s, replaces the link and leaves the folder',
    async (target) => {
      const s = local();
      s.file('x/y', 'y');
      s.file('x/D/k', 'k');
      s.file('other/D/k', 'k');
      s.link('x/L', target);
      await s.executor.move(s.at('x/y'), s.at('x/L/'));
      expect(await readText(s.executor, s.at('x/L'))).toBe('y');
      expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
      expect(await readText(s.executor, s.at('other/D/k'))).toBe('k');
    },
  );

  test.each(['D', '../other/D'])(
    'a move of a folder onto x/L/, L a link to %s, replaces the link and leaves the folder',
    async (target) => {
      const s = local();
      s.file('x/E/e', 'e');
      s.file('x/D/k', 'k');
      s.file('other/D/k', 'k');
      s.link('x/L', target);
      await s.executor.move(s.at('x/E'), s.at('x/L/'));
      expect((await s.executor.stat(s.at('x/L')))?.type).toBe('directory');
      expect(await s.executor.list(s.at('x/L'))).toEqual(['e']);
      expect(await s.executor.list(s.at('x/D'))).toEqual(['k']);
      expect(await s.executor.list(s.at('other/D'))).toEqual(['k']);
    },
  );

  test.each(['.', '..'])(
    'a move onto x/A/, A a link to %s, replaces the link and keeps every other entry',
    async (target) => {
      const s = local();
      s.file('w/x/y', 'y');
      s.file('w/x/F', 'F');
      s.file('w/keep', 'keep');
      s.link('w/x/A', target);
      await s.executor.move(s.at('w/x/y'), s.at('w/x/A/'));
      expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'F']);
      expect(await readText(s.executor, s.at('w/x/A'))).toBe('y');
      expect(await s.executor.list(s.at('w'))).toEqual(['keep', 'x']);
    },
  );

  test('a move of x/E onto x/B/, B a link to E/inner, keeps inner inside E', async () => {
    const s = local();
    s.file('x/E/inner/i', 'i');
    s.link('x/B', 'E/inner');
    await s.executor.move(s.at('x/E'), s.at('x/B/'));
    expect(await s.executor.list(s.at('x'))).toEqual(['B']);
    expect(await readText(s.executor, s.at('x/B/inner/i'))).toBe('i');
  });

  test.each(['missing', '../other/missing'])(
    'a move onto x/LN/, LN a link to %s, replaces the link and creates nothing where it pointed',
    async (target) => {
      const s = local();
      s.file('x/y', 'y');
      s.dir('other');
      s.link('x/LN', target);
      await s.executor.move(s.at('x/y'), s.at('x/LN/'));
      expect(await readText(s.executor, s.at('x/LN'))).toBe('y');
      expect(await s.executor.list(s.at('x'))).toEqual(['LN']);
      expect(await s.executor.list(s.at('other'))).toEqual([]);
    },
  );

  test.each(['D', '../other/D'])(
    'a move of x/L/, L a link to %s, moves the link and leaves the folder',
    async (target) => {
      const s = local();
      s.file('x/D/k', 'k');
      s.file('other/D/k', 'k');
      s.link('x/L', target);
      await s.executor.move(s.at('x/L/'), s.at('x/z'));
      expect(await s.executor.stat(s.at('x/z'))).toMatchObject({
        type: 'symlink',
        linkTarget: target,
      });
      expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
      expect(await readText(s.executor, s.at('other/D/k'))).toBe('k');
    },
  );

  test('a move between a path and the same path with a trailing slash changes nothing', async () => {
    const s = local();
    s.file('x/E/e', 'e');
    s.link('x/ES', 'E');
    s.link('x/L', 'E');
    const before = s.snapshot();
    await s.executor.move(s.at('x/ES'), s.at('x/ES/'));
    await s.executor.move(s.at('x/ES/'), s.at('x/ES'));
    await s.executor.move(s.at('x/L/'), s.at('x/L'));
    expect(s.snapshot()).toEqual(before);
  });

  test('a copy of x/L/ copies the link as a link', async () => {
    const s = local();
    s.file('x/D/k', 'k');
    s.link('x/L', 'D');
    await s.executor.copy(s.at('x/L/'), s.at('x/z'));
    expect(await s.executor.stat(s.at('x/z'))).toMatchObject({ type: 'symlink', linkTarget: 'D' });
  });

  test('a copy onto x/LF/ or x/LN/ rejects and changes nothing', async () => {
    const s = local();
    s.file('x/y', 'y');
    s.file('x/F', 'F');
    s.link('x/LF', 'F');
    s.link('x/LN', 'missing');
    const before = s.snapshot();
    await expect(s.executor.copy(s.at('x/y'), s.at('x/LF/'))).rejects.toThrow();
    await expect(s.executor.copy(s.at('x/y'), s.at('x/LN/'))).rejects.toThrow();
    expect(s.snapshot()).toEqual(before);
  });

  test('a copy onto x/F/ replaces F', async () => {
    const s = local();
    s.file('x/y', 'y');
    s.file('x/F', 'F');
    await s.executor.copy(s.at('x/y'), s.at('x/F/'));
    expect(await readText(s.executor, s.at('x/F'))).toBe('y');
  });

  test('200 reads of x/La/, La an absolute link to a file, give the bytes every time', async () => {
    for (let i = 0; i < 200; i += 1) {
      const s = local();
      s.file('x/F', 'F');
      s.link('x/La', s.at('x/F'));
      expect(await readText(s.executor, s.at('x/La/'))).toBe('F');
    }
  });
});

describe('a . part is dropped', () => {
  test('a remove of x/D/. removes D whole', async () => {
    const s = local();
    s.file('x/D/sub/s', 's');
    s.file('x/keep', 'keep');
    await s.executor.remove(s.at('x/D/.'));
    expect(await s.executor.list(s.at('x'))).toEqual(['keep']);
  });

  test('a remove of x/L/. removes the link', async () => {
    const s = local();
    s.file('x/D/k', 'k');
    s.link('x/L', 'D');
    await s.executor.remove(s.at('x/L/.'));
    expect(await s.executor.list(s.at('x'))).toEqual(['D']);
    expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
  });

  test('x/F/. reads as x/F', async () => {
    const s = local();
    s.file('x/F', 'F');
    expect(await readText(s.executor, s.at('x/F/.'))).toBe('F');
  });

  test('a write to x/missing/. writes the file x/missing', async () => {
    const s = local();
    s.dir('x');
    await s.executor.writeFile(s.at('x/missing/.'), 'm', 0o644);
    expect(await readText(s.executor, s.at('x/missing'))).toBe('m');
  });

  test('doubled slashes name the same entry, and physicalPath collapses them', async () => {
    const s = local();
    s.file('x/y/f', 'f');
    expect(await readText(s.executor, `/${s.at('x//y/f')}`)).toBe('f');
    expect(await readText(s.executor, `//${s.at('x/y/f')}`)).toBe('f');
    expect(await s.executor.list(`/${s.at('x//y')}`)).toEqual(['f']);
    expect(await s.executor.physicalPath(`//${s.at('x//y//f')}`)).toBe(
      `${realpathSync(s.at('x/y'))}/f`,
    );
    await s.executor.writeFile(s.at('x//y//g'), 'g', 0o644);
    expect(await readText(s.executor, s.at('x/y/g'))).toBe('g');
  });
});

/** Every method, given `path` in each place it takes one; `other` is a file in the fixture. */
function everyMethod(e: Executor, path: string, other: string): [string, () => Promise<unknown>][] {
  return [
    ['readFile', () => e.readFile(path)],
    ['stat', () => e.stat(path)],
    ['stat with follow', () => e.stat(path, { follow: true })],
    ['list', () => e.list(path)],
    ['physicalPath', () => e.physicalPath(path)],
    ['physicalPath with follow', () => e.physicalPath(path, { follow: true })],
    ['writeFile', () => e.writeFile(path, 'x', 0o644)],
    ['copy from', () => e.copy(path, `${other}-copy`)],
    ['copy to', () => e.copy(other, path)],
    ['move from', () => e.move(path, `${other}-moved`)],
    ['move to', () => e.move(other, path)],
    ['remove', () => e.remove(path)],
    ['run in', () => e.run('program', [], { cwd: path })],
  ];
}

describe('a .. part rejects in every method and changes nothing', () => {
  const shapes = ['x/D/..', 'x/L/..', 'x/U/..', 'x/a/../b', 'x/F/..', 'x/missing/../F2'];
  test.each(shapes)('%s', async (shape) => {
    const s = local();
    s.file('x/D/k', 'k');
    s.file('x/F', 'F');
    s.file('x/F2', 'F2');
    s.file('x/b', 'b');
    s.file('x/q', 'q');
    s.dir('x/a');
    s.link('x/L', 'D');
    s.link('x/U', '..');
    const before = s.snapshot();
    for (const [method, call] of everyMethod(s.executor, s.at(shape), s.at('x/q'))) {
      await expect(call(), method).rejects.toThrow(/^EINVAL: /);
    }
    expect(s.snapshot()).toEqual(before);
  });

  test('a write or copy through a missing folder and .. creates no folder', async () => {
    const s = local();
    s.file('x/F2', 'F2');
    s.file('x/src', 'src');
    s.file('x/y', 'y');
    s.file('x/D/sub/.keep', '');
    s.link('x/L', 'D');
    const before = s.snapshot();
    await expect(s.executor.writeFile(s.at('x/missing/../F2'), 'n', 0o644)).rejects.toThrow();
    await expect(s.executor.copy(s.at('x/src'), s.at('x/missing/../y'))).rejects.toThrow();
    await expect(s.executor.writeFile(s.at('x/L/sub/../k'), 'n', 0o644)).rejects.toThrow();
    expect(s.snapshot()).toEqual(before);
  });

  test('a move onto x/L/../L rejects and leaves L and y', async () => {
    const s = local();
    s.file('x/y', 'y');
    s.file('x/D/k', 'k');
    s.link('x/L', 'D');
    const before = s.snapshot();
    await expect(s.executor.move(s.at('x/y'), s.at('x/L/../L'))).rejects.toThrow('EINVAL');
    expect(s.snapshot()).toEqual(before);
  });
});

describe('paths the rule rejects before anything is touched', () => {
  test.each([
    ['the empty string', ''],
    ['a relative path', 'a/b'],
    ['a path starting ./', './a'],
    ['a path starting ../', '../a'],
    ['an unexpanded ~/ path', '~/x'],
    ['an unexpanded ~', '~'],
    ['a NUL', '/a/\0b'],
    ['an unpaired surrogate', '/a/\uD800'],
  ])('%s rejects in every method', async (_, path) => {
    const s = local();
    s.file('x/q', 'q');
    const before = s.snapshot();
    for (const [method, call] of everyMethod(s.executor, path, s.at('x/q'))) {
      await expect(call(), method).rejects.toThrow(/^EINVAL: /);
    }
    expect(s.snapshot()).toEqual(before);
  });

  test('an unpaired surrogate inside the fixture rejects, and nothing is written', async () => {
    const s = local();
    s.dir('x');
    await expect(s.executor.writeFile(s.at('x/\uD800'), 'x', 0o644)).rejects.toThrow('EINVAL');
    expect(await s.executor.list(s.at('x'))).toEqual([]);
  });

  test('a rejection is a rejected promise, not a throw', () => {
    const { executor } = local();
    const result = executor.readFile('a');
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toThrow('EINVAL');
  });
});

describe("the executor's home", () => {
  test('a trailing slash is dropped when the executor is made', () => {
    expect(createLocalExecutor('/home/user/', async () => undefined).home).toBe('/home/user');
    expect(createLocalExecutor('//', async () => undefined).home).toBe('/');
  });

  test.each(['', 'home/user', '~', '/home/../user'])(
    'a home of %j throws when the executor is made',
    (home) => {
      expect(() => createLocalExecutor(home, async () => undefined)).toThrow(/^EINVAL: /);
    },
  );

  test('a home that is a link resolves ~/x under the home as given and names it as the link', async () => {
    const s = local();
    s.file('real/x', 'x');
    s.link('linked', 'real');
    const executor = createLocalExecutor(s.at('linked'), async () => undefined);
    expect(resolvePath(executor, '~/x')).toBe(s.at('linked/x'));
    expect(await executor.physicalPath(executor.home)).toBe(`${realpathSync(s.at(''))}/linked`);
    expect(await executor.physicalPath(executor.home, { follow: true })).toBe(
      realpathSync(s.at('real')),
    );
  });
});

describe('odd entries', () => {
  test('names with a newline, tab, leading dash, trailing space or dot, backslash, or glob characters pass through', async () => {
    const s = local();
    const names = [
      'line\nbreak',
      'tab\there',
      '-dash',
      'space ',
      'dot.',
      String.raw`back\slash`,
      '*?[g]',
    ];
    for (const name of names) {
      await s.executor.writeFile(s.at(`x/${name}`), name, 0o644);
      expect(await readText(s.executor, s.at(`x/${name}`)), name).toBe(name);
      expect((await s.executor.stat(s.at(`x/${name}`)))?.type, name).toBe('file');
    }
    expect(await s.executor.list(s.at('x'))).toEqual(names.toSorted());
  });

  test('a read of a FIFO rejects without blocking, and stat says other', async () => {
    const s = local();
    s.dir('x');
    Bun.spawnSync(['mkfifo', s.at('x/fifo')]);
    await expect(s.executor.readFile(s.at('x/fifo'))).rejects.toThrow();
    expect((await s.executor.stat(s.at('x/fifo')))?.type).toBe('other');
  }, 2000);

  test('a read of a socket rejects, and stat says other', async () => {
    const s = local();
    s.dir('x');
    const server = createServer();
    server.listen(s.at('x/s'));
    await once(server, 'listening');
    try {
      await expect(s.executor.readFile(s.at('x/s'))).rejects.toThrow();
      expect((await s.executor.stat(s.at('x/s')))?.type).toBe('other');
    } finally {
      server.close();
    }
  }, 2000);

  test('a physical path of a socket names the socket', async (context) => {
    const s = local();
    s.dir('x');
    const server = createServer();
    try {
      server.listen(s.at('x/s'));
      await once(server, 'listening');
    } catch {
      context.skip('no socket can be made here');
    }
    try {
      expect(await s.executor.physicalPath(s.at('x/s'))).toBe(`${realpathSync(s.at('x'))}/s`);
    } finally {
      server.close();
    }
  }, 2000);

  test.each([
    ['another spelling of the one entry', 'A', '/f', '/f/a', ['a'], 'a'],
    [
      'a spelling the folding of text would not match',
      '\u03c2',
      '/f',
      '/f/\u03a3',
      ['\u03a3'],
      '\u03a3',
    ],
    ['another hard link in the same folder', 'b', '/f', '/f/a', ['a', 'b'], 'b'],
    ['another hard link in another folder', 'b', '/f', '/g/b', ['b'], 'b'],
    ['another hard link in another folder under another name', 'b', '/f', '/g/a', ['b'], 'b'],
    [
      'another hard link in another folder, for a name the folder does not list',
      'B',
      '/f',
      '/g/a',
      ['b'],
      'B',
    ],
  ])(
    'the stored name of a last part is the real path name only for %s',
    (_, given, folder, resolved, listed, expected) => {
      expect(storedName(given, folder, resolved, listed)).toBe(expected);
    },
  );

  test('a physical path of either of two hard links to one file names the link it was given', async () => {
    for (let i = 0; i < 200; i++) {
      const s = local();
      s.file('x/a', 'a');
      linkSync(s.at('x/a'), s.at('x/b'));
      const x = realpathSync(s.at('x'));
      expect(await s.executor.physicalPath(s.at('x/a'))).toBe(`${x}/a`);
      expect(await s.executor.physicalPath(s.at('x/b'))).toBe(`${x}/b`);
    }
  });

  test('a link to itself and a loop of links: following rejects, stat and physicalPath name the link, remove removes it', async () => {
    const s = local();
    const real = realpathSync(s.at(''));
    s.link('x/LS', 'LS');
    s.link('x/P', 'Q');
    s.link('x/Q', 'P');
    for (const name of ['LS', 'P']) {
      await expect(s.executor.readFile(s.at(`x/${name}`))).rejects.toThrow('ELOOP');
      await expect(s.executor.list(s.at(`x/${name}`))).rejects.toThrow('ELOOP');
      await expect(s.executor.stat(s.at(`x/${name}`), { follow: true })).rejects.toThrow('ELOOP');
      expect((await s.executor.stat(s.at(`x/${name}`)))?.type).toBe('symlink');
      expect(await s.executor.physicalPath(s.at(`x/${name}`))).toBe(`${real}/x/${name}`);
      expect(await s.executor.physicalPath(s.at(`x/${name}`), { follow: true })).toBe(
        `${real}/x/${name}`,
      );
    }
    await s.executor.remove(s.at('x/LS'));
    await s.executor.remove(s.at('x/P'));
    expect(await s.executor.list(s.at('x'))).toEqual(['Q']);
  });

  test('a write to a name of 255 bytes succeeds', async () => {
    const s = local();
    const name = 'n'.repeat(255);
    await s.executor.writeFile(s.at(`x/${name}`), 'long', 0o644);
    expect(await readText(s.executor, s.at(`x/${name}`))).toBe('long');
    expect(await s.executor.list(s.at('x'))).toEqual([name]);
  });

  test('a name over 255 bytes, or a path over the limit, rejects', async () => {
    const s = local();
    s.dir('x');
    await expect(
      s.executor.writeFile(s.at(`x/${'n'.repeat(256)}`), 'x', 0o644),
    ).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
    await expect(s.executor.readFile(s.at(`x/${'d/'.repeat(3000)}f`))).rejects.toMatchObject({
      code: 'ENAMETOOLONG',
    });
    expect(await s.executor.list(s.at('x'))).toEqual([]);
  });

  test('a move between two hard links to one file in one folder leaves both names', async () => {
    const s = local();
    s.file('x/a', 'a');
    linkSync(s.at('x/a'), s.at('x/b'));
    await s.executor.move(s.at('x/a'), s.at('x/b'));
    expect(await s.executor.list(s.at('x'))).toEqual(['a', 'b']);
  });

  test('a move between hard links in two folders rejects as a move between folders', async () => {
    const s = local();
    s.file('x/a', 'a');
    s.dir('y');
    linkSync(s.at('x/a'), s.at('y/b'));
    await expect(s.executor.move(s.at('x/a'), s.at('y/b'))).rejects.toThrow('same folder');
    expect(await s.executor.list(s.at('x'))).toEqual(['a']);
    expect(await s.executor.list(s.at('y'))).toEqual(['b']);
  });

  test('a write or a copy onto a hard-linked file leaves the other name its old content', async () => {
    const s = local();
    s.file('x/a', 'old');
    s.file('x/src', 'copied');
    linkSync(s.at('x/a'), s.at('x/b'));
    linkSync(s.at('x/a'), s.at('x/c'));
    await s.executor.writeFile(s.at('x/a'), 'written', 0o644);
    await s.executor.copy(s.at('x/src'), s.at('x/b'));
    expect(await readText(s.executor, s.at('x/a'))).toBe('written');
    expect(await readText(s.executor, s.at('x/b'))).toBe('copied');
    expect(await readText(s.executor, s.at('x/c'))).toBe('old');
  });

  test('a real path that is not valid UTF-8 rejects, and the folder its text would name is untouched', async (context) => {
    const s = local();
    // `x/L` links to a folder named `d` and the byte 255. Decoded loosely, its real path reads as
    // the sibling folder named `d` and the replacement character.
    s.file('x/d\ufffd/f', 'sibling');
    s.file('x/d\ufffd/a', 'sibling');
    const bad = Buffer.concat([Buffer.from(`${s.at('x')}/`), Buffer.from([100, 255])]);
    try {
      mkdirSync(bad);
    } catch {
      context.skip('the volume refuses a name that is not valid UTF-8');
    }
    writeFileSync(Buffer.concat([bad, Buffer.from('/f')]), 'real');
    writeFileSync(Buffer.concat([bad, Buffer.from('/a')]), 'real');
    symlinkSync(Buffer.from([100, 255]), s.at('x/L'));
    await expect(s.executor.remove(s.at('x/L/f'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.move(s.at('x/L/a'), s.at('x/L/b'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.physicalPath(s.at('x/L/f'))).rejects.toThrow('not valid UTF-8');
    await expect(s.executor.copy(s.at('x/L/f'), s.at('x/L/g'))).rejects.toThrow('not valid UTF-8');
    expect(await s.executor.list(s.at('x/d\ufffd'))).toEqual(['a', 'f']);
    expect(readFileSync(Buffer.concat([bad, Buffer.from('/f')]), 'utf8')).toBe('real');
    expect(readFileSync(Buffer.concat([bad, Buffer.from('/a')]), 'utf8')).toBe('real');
  });

  test('a list of a folder that holds a name that is not valid UTF-8 rejects', async (context) => {
    const s = local();
    s.file('x/fine', '');
    const folder = Buffer.from(`${s.at('x')}/`);
    try {
      writeFileSync(Buffer.concat([folder, Buffer.from([102, 255])]), '');
    } catch {
      context.skip('the volume refuses a name that is not valid UTF-8');
    }
    await expect(s.executor.list(s.at('x'))).rejects.toThrow('not valid UTF-8');
  });
});

/** Whether the volume under `folder` finds `b` when `a` exists: it ignores the difference. */
function ignoresDifference(folder: string, a: string, b: string): boolean {
  writeFileSync(`${folder}/${a}`, '');
  try {
    lstatSync(`${folder}/${b}`);
    return true;
  } catch {
    return false;
  }
}

describe('spellings on a volume that ignores the difference', () => {
  test('a move onto a name that differs only in case changes nothing', async (context) => {
    const s = local();
    s.dir('x');
    if (!ignoresDifference(s.at('x'), 'a', 'A')) {
      context.skip('the volume keeps case apart');
    }
    const before = s.snapshot();
    await s.executor.move(s.at('x/a'), s.at('x/A'));
    expect(s.snapshot()).toEqual(before);
  });

  test.for([
    ['case', 'Stored', 'sTORED'],
    ['Unicode form', 'caf\u00e9', 'cafe\u0301'],
  ] as const)(
    'physicalPath gives the stored spelling of a file and a folder that differ in %s',
    async ([, stored, other], context) => {
      const s = local();
      s.dir('x');
      if (
        !ignoresDifference(s.at('x'), stored, other) ||
        realpathSync(s.at(`x/${other}`)) !== realpathSync(s.at(`x/${stored}`))
      ) {
        context.skip('the volume keeps the spellings apart, or its real path keeps the given one');
      }
      s.dir(`y/${stored}`);
      const x = realpathSync(s.at('x'));
      expect(await s.executor.physicalPath(s.at(`x/${other}`))).toBe(`${x}/${stored}`);
      expect(await s.executor.physicalPath(s.at(`y/${other}`))).toBe(
        `${realpathSync(s.at('y'))}/${stored}`,
      );
    },
  );
});

describe('the scripted executor', () => {
  test('an unscripted program resolves undefined, and every call is recorded', async () => {
    const executor = scriptedExecutor(makeScratchDirectory('scripted'), {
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
    const executor = scriptedExecutor(makeScratchDirectory('scripted'));
    expect(await executor.run('toString', [])).toBeUndefined();
    expect(await executor.run('__proto__', [])).toBeUndefined();
    expect(await executor.run('constructor', [])).toBeUndefined();
  });
});

describe("the paths a run's program and working folder take", () => {
  function recording() {
    const calls: [string, RunOptions | undefined][] = [];
    const executor = createLocalExecutor('/home/user', async (program, _args, options) => {
      calls.push([program, options]);
      return { code: 0, stdout: '', stderr: '' };
    });
    return { executor, calls };
  }

  test('a working folder that fails the rule rejects before the program starts', async () => {
    const { executor, calls } = recording();
    for (const cwd of ['', 'rel', '~/w', '/a/../b']) {
      await expect(executor.run('git', [], { cwd })).rejects.toThrow(/^EINVAL: /);
    }
    expect(calls).toEqual([]);
  });

  test('a working folder reaches the program as the rule gives it', async () => {
    const { executor, calls } = recording();
    await executor.run('git', [], { cwd: '/a//b/', input: 'in' });
    expect(calls).toEqual([['git', { cwd: '/a/b', input: 'in' }]]);
  });

  test('a program with a / goes through the rule, and a bare name does not', async () => {
    const { executor, calls } = recording();
    await expect(executor.run('bin/tool', [])).rejects.toThrow(/^EINVAL: /);
    await expect(executor.run('/opt/../tool', [])).rejects.toThrow(/^EINVAL: /);
    await executor.run('//usr/bin/./git', []);
    await executor.run('git', ['../a']);
    expect(calls.map(([program]) => program)).toEqual(['/usr/bin/git', 'git']);
  });
});

/** The part of Loom's host the local executor reads, spawning real programs from `/`. */
function realHost(home: string, path = '/usr/bin:/bin'): LoomHost {
  const handle = processHandle();
  return {
    home,
    env: { PATH: path, KEEP: 'kept' },
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<LoomHost> as LoomHost;
}

describe("the local executor's programs", () => {
  let home = '';
  let executor: ReturnType<typeof localExecutor>;

  beforeEach(() => {
    home = makeScratchDirectory('run');
    executor = localExecutor(realHost(home), new AbortController().signal);
  });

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

  test('a program sees no PATH entry that does not start with /, from the account or the run', async () => {
    const relative = localExecutor(realHost(home, '.:bin:/usr/bin'), new AbortController().signal);
    const fromAccount = (await relative.run('/usr/bin/env', []))?.stdout ?? '';
    expect(fromAccount.split('\n')).toContain(`PATH=${home}/.local/bin:/usr/bin`);
    const fromRun = (await relative.run('/usr/bin/env', [], { env: { PATH: 'x:/bin' } }))?.stdout;
    expect(fromRun?.split('\n')).toContain(`PATH=${home}/.local/bin:/bin`);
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
