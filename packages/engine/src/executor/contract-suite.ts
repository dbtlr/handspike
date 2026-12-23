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
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { describe, expect, onTestFinished, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { readText, resolvePath } from './executor.js';
import type { Executor } from './executor.js';

// The executor contract (executor.ts) as tests any executor can run: the local executor, the
// remote executor's client over a channel, and the Hub's SSH executor. A subject seeds and
// inspects its files without the executor under test, so a test sees what the executor did, not
// what it says it did.

/** What a machine offers a test to seed and inspect files, apart from the executor under test. */
export type Fixture = {
  /** The folder the test's paths are in, two below the fixture's root, so a `..` lands inside it. */
  home: string;
  /**
   * The home of the account the executor acts as, as the machine gives it apart from the executor
   * under test. The local fixture's executor has `home` as its home; one on another machine has
   * the account's real home, which holds no fixture.
   */
  accountHome: string;
  /** An absolute path inside the executor's home. */
  at(path: string): string;
  /** Seeds a file, creating parents. */
  file(path: string, content: string): Promise<void>;
  /** Seeds a folder, creating parents. */
  dir(path: string): Promise<void>;
  /** Seeds a symbolic link. */
  link(path: string, target: string): Promise<void>;
  /** Seeds another hard link, `path`, to the file at `existing`, creating parents. */
  hardLink(path: string, existing: string): Promise<void>;
  /** Seeds a FIFO, creating parents. */
  fifo(path: string): Promise<void>;
  /** Whether anything, a link that leads nowhere included, is at the path. */
  exists(path: string): Promise<boolean>;
  /** The real path of an absolute path, as the filesystem resolves it. */
  realPath(absolute: string): Promise<string>;
  /** Every entry under the fixture's root, with what it holds, to tell that nothing changed. */
  snapshot(): Promise<Record<string, string>>;
};

/** An executor under test, with the fixture of the machine it acts on. */
export type Subject = Fixture & {
  executor: Executor;
  /**
   * Ends what the executor started, as cancelling does: a run still going ends its program and
   * resolves with the exit code it ends with.
   */
  close(): Promise<void>;
};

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

/**
 * A fixture on this machine, in a new scratch folder the running test removes when it finishes.
 * Call it in a test or a `beforeEach`.
 */
export function localFixture(): Fixture {
  const root = makeScratchDirectory('executor');
  const home = `${root}/fixture/home`;
  mkdirSync(home, { recursive: true });
  // Not join, which would apply a `..` as text before the filesystem sees it.
  const at = (path: string) => `${home}/${path}`;
  const parentOf = (path: string) => mkdirSync(join(at(path), '..'), { recursive: true });
  return {
    home,
    accountHome: home,
    at,
    file: async (path, content) => {
      parentOf(path);
      writeFileSync(at(path), content);
    },
    dir: async (path) => {
      mkdirSync(at(path), { recursive: true });
    },
    link: async (path, target) => {
      parentOf(path);
      symlinkSync(target, at(path));
    },
    hardLink: async (path, existing) => {
      parentOf(path);
      linkSync(at(existing), at(path));
    },
    fifo: async (path) => {
      parentOf(path);
      if (Bun.spawnSync(['mkfifo', at(path)]).exitCode !== 0) {
        throw new Error(`mkfifo could not make ${JSON.stringify(path)}`);
      }
    },
    exists: async (path) => {
      try {
        lstatSync(at(path));
        return true;
      } catch {
        return false;
      }
    },
    realPath: async (absolute) => realpathSync(absolute),
    snapshot: async () => snapshot(root),
  };
}

/**
 * The part of Loom's host the local executor reads, spawning real programs from `/` with only the
 * environment given, so a test states the account's environment. The machine's own sudo never runs:
 * its rules differ, and a continuous integration runner's allow everything without a password. A test
 * that needs sudo scripts it.
 */
export function programHost(home: string, path = '/usr/bin:/bin'): LoomHost {
  const handle = processHandle();
  return {
    home,
    env: { PATH: path, KEEP: 'kept' },
    spawn: (command, args, options) =>
      handle.spawn(command === '/usr/bin/sudo' ? '/usr/bin/false' : command, args, {
        ...options,
        cwd: options?.cwd ?? '/',
        env: options?.env ?? {},
      }),
  } as Partial<LoomHost> as LoomHost;
}

/** Whether the volume under `folder` finds `b` when `a` exists: it ignores the difference. */
async function ignoresDifference(s: Fixture, folder: string, a: string, b: string) {
  await s.file(`${folder}/${a}`, '');
  return s.exists(`${folder}/${b}`);
}

async function withFolderLink(
  subject: () => Promise<Subject>,
  add: (s: Subject) => Promise<void>,
): Promise<Subject> {
  const s = await subject();
  await s.file('x/D/k', 'k');
  await s.file('other/D/k', 'k');
  await add(s);
  return s;
}

/** Links to a folder in every form the catalog lists: relative, absolute, a chain, elsewhere. */
const folderLinks: [string, (s: Subject) => Promise<void>][] = [
  ['a relative link', (s) => s.link('x/L', 'D')],
  ['an absolute link', (s) => s.link('x/L', s.at('x/D'))],
  [
    'a chain of links',
    async (s) => {
      await s.link('x/M', 'D');
      await s.link('x/L', 'M');
    },
  ],
  ['a link into another folder', (s) => s.link('x/L', '../other/D')],
];

/** Every method, given `path` in each place it takes one; `other` is a file in the fixture. */
function everyMethod(e: Executor, path: string, other: string): [string, () => Promise<unknown>][] {
  return [
    ['readFile', () => e.readFile(path)],
    ['stat', () => e.stat(path)],
    ['stat with follow', () => e.stat(path, { follow: true })],
    ['list', () => e.list(path)],
    ['physicalPath', () => e.physicalPath(path)],
    ['physicalPath with follow', () => e.physicalPath(path, { follow: true })],
    ['writeLink', () => e.writeLink(path, other)],
    ['link target', () => e.writeLink(other, path)],
    ['guarded path', () => e.guardedChange(path, null, { content: 'a', mode: 0o600 })],
    ['guarded link target', () => e.guardedChange(other, null, { target: path })],
    [
      'guarded backup',
      () => e.guardedChange(other, { sha256: sha256('a'), mode: 0o600 }, null, path),
    ],
    ['unlink', () => e.unlink(path)],
    ['writeFile', () => e.writeFile(path, 'x', 0o644)],
    ['copy from', () => e.copy(path, `${other}-copy`)],
    ['copy to', () => e.copy(other, path)],
    ['move from', () => e.move(path, `${other}-moved`)],
    ['move to', () => e.move(other, path)],
    ['remove', () => e.remove(path)],
    ['run in', () => e.run('program', [], { cwd: path })],
  ];
}

/**
 * Declares the executor contract's tests for one executor. `makeSubject` is called in each test
 * that needs a subject, so the subject's fixture is that test's own, and the subject is closed
 * when the test ends.
 */
export function describeExecutorContract(
  executorName: string,
  makeSubject: () => Promise<Subject>,
): void {
  const subject = async (): Promise<Subject> => {
    const made = await makeSubject();
    onTestFinished(() => made.close());
    return made;
  };
  describe(executorName, () => {
    describe('files', () => {
      test('a guarded creation installs a complete file only at an empty name', async () => {
        const s = await subject();
        const at = s.at('sub/file');
        const file = { content: 'first', mode: 0o640 };
        await s.executor.guardedChange(at, null, file);
        expect(await s.executor.stat(at)).toMatchObject({ type: 'file', mode: 0o640 });
        await expect(
          s.executor.guardedChange(at, null, { target: s.at('missing') }),
        ).rejects.toMatchObject({
          code: 'ECHANGED',
          message: expect.stringContaining('plan again'),
        });
        expect(await readText(s.executor, at)).toBe('first');
      });

      test('a guarded conversion backs up the file and then the raw dangling link before removal', async () => {
        const s = await subject();
        const at = s.at('file');
        const target = s.at('missing');
        const expected = { sha256: sha256('first'), mode: 0o640 };
        await s.executor.guardedChange(at, null, { content: 'first', mode: 0o640 });
        await s.executor.guardedChange(at, expected, { target }, s.at('backup/file'));
        expect(await readText(s.executor, s.at('backup/file'))).toBe('first');
        expect((await s.executor.stat(s.at('backup/file')))?.mode).toBe(0o640);
        expect((await s.executor.stat(at))?.linkTarget).toBe(target);
        await s.executor.guardedChange(
          `${at}/.`,
          { targetHash: sha256(target) },
          null,
          s.at('backup/link'),
        );
        expect(await s.exists('file')).toBe(false);
        expect((await s.executor.stat(s.at('backup/link')))?.linkTarget).toBe(target);
      });

      test('a guarded removal refuses a changed mode, content or raw target before backup', async () => {
        const s = await subject();
        const at = s.at('file');
        await s.executor.guardedChange(at, null, { content: 'first', mode: 0o640 });
        await s.link('link', '../missing');
        const backup = s.at('backup');
        for (const expected of [
          { sha256: sha256('first'), mode: 0o644 },
          { sha256: sha256('other'), mode: 0o640 },
        ]) {
          await expect(s.executor.guardedChange(at, expected, null, backup)).rejects.toMatchObject({
            code: 'ECHANGED',
          });
        }
        await expect(
          s.executor.guardedChange(s.at('link'), { targetHash: sha256('missing') }, null, backup),
        ).rejects.toMatchObject({ code: 'ECHANGED' });
        expect(await readText(s.executor, at)).toBe('first');
        expect((await s.executor.stat(s.at('link')))?.linkTarget).toBe('../missing');
        expect(await s.exists('backup')).toBe(false);
      });

      test('a guarded change installs bytes that are not text as given', async () => {
        const s = await subject();
        const content = new Uint8Array([0, 255, 10, 233]);
        await s.executor.guardedChange(s.at('binary'), null, { content, mode: 0o700 });
        expect(await s.executor.readFile(s.at('binary'))).toEqual(content);
      });

      // The folder's name is kept on disk across a crash, so a later version must still know it.
      test('a creation where a crash left the original aside puts it back and refuses', async () => {
        const s = await subject();
        const name = `.handspike-${sha256('settings').slice(0, 16)}-abc123`;
        await s.file(`${name}/original`, 'theirs');
        await s.file(`${name}/new`, 'ours');
        const create = () =>
          s.executor.guardedChange(s.at('settings'), null, { content: 'ours', mode: 0o644 });
        await expect(create()).rejects.toMatchObject({
          code: 'ECHANGED',
          message: expect.stringContaining('plan again'),
        });
        expect(await readText(s.executor, s.at('settings'))).toBe('theirs');
        expect(await s.exists(name)).toBe(false);
      });

      test('guarded replacement through a parent that depends on the old link changes the entry it was given', async () => {
        const s = await subject();
        await s.dir('sub');
        await s.link('entry', 'sub');
        await s.link('via', 'entry/..');
        await s.executor.guardedChange(
          s.at('via/entry'),
          { targetHash: sha256('sub') },
          { target: s.at('sub') },
        );
        expect((await s.executor.stat(s.at('entry')))?.linkTarget).toBe(s.at('sub'));
      });

      test('a path with nothing at it reads, stats, and lists as null', async () => {
        const { executor, at } = await subject();
        expect(await executor.readFile(at('none'))).toBeNull();
        expect(await executor.stat(at('none'))).toBeNull();
        expect(await executor.list(at('none'))).toBeNull();
      });

      test("stat reports a file's size in bytes", async () => {
        const s = await subject();
        await s.file('a.txt', 'abcd');
        expect(await s.executor.stat(s.at('a.txt'))).toMatchObject({ type: 'file', size: 4 });
        await s.file('empty', '');
        expect((await s.executor.stat(s.at('empty')))?.size).toBe(0);
      });

      test('a read within the bound gives the bytes, and one past it rejects with EFBIG', async () => {
        const s = await subject();
        await s.file('a.txt', 'abcd');
        expect(await readText(s.executor, s.at('a.txt'))).toBe('abcd');
        expect(await s.executor.readFile(s.at('a.txt'), { maxBytes: 4 })).toEqual(
          new TextEncoder().encode('abcd'),
        );
        await expect(s.executor.readFile(s.at('a.txt'), { maxBytes: 3 })).rejects.toMatchObject({
          code: 'EFBIG',
        });
        expect(await s.executor.readFile(s.at('none'), { maxBytes: 3 })).toBeNull();
      });

      test('reading a folder and listing a file reject', async () => {
        const s = await subject();
        await s.file('dir/a.txt', 'a');
        await expect(s.executor.readFile(s.at('dir'))).rejects.toThrow();
        await expect(s.executor.list(s.at('dir/a.txt'))).rejects.toThrow();
      });

      test('a write creates parents, sets the mode, and replaces the content', async () => {
        const s = await subject();
        await s.executor.writeFile(s.at('a/b/c.txt'), 'one', 0o600);
        await s.executor.writeFile(s.at('a/b/c.txt'), new TextEncoder().encode('two'), 0o755);
        expect(await readText(s.executor, s.at('a/b/c.txt'))).toBe('two');
        expect((await s.executor.stat(s.at('a/b/c.txt')))?.mode).toBe(0o755);
        expect(await s.executor.list(s.at('a/b'))).toEqual(['c.txt']);
      });

      test('a link replaces an entry, permits a missing target and unlinks without removing folders', async () => {
        const s = await subject();
        await s.executor.writeLink(s.at('dir/link'), s.at('missing'));
        expect((await s.executor.stat(s.at('dir/link')))?.linkTarget).toBe(s.at('missing'));
        await s.file('target', 'safe');
        await s.executor.writeLink(s.at('dir/link'), s.at('target'));
        await expect(s.executor.unlink(s.at('dir'))).rejects.toThrow();
        await s.executor.unlink(s.at('dir/link'));
        expect(await s.exists('dir/link')).toBe(false);
        expect(await readText(s.executor, s.at('target'))).toBe('safe');
      });

      test('a write replaces a link rather than following it', async () => {
        const s = await subject();
        await s.file('real.txt', 'real');
        await s.link('link.txt', s.at('real.txt'));
        await s.executor.writeFile(s.at('link.txt'), 'new', 0o644);
        expect(await readText(s.executor, s.at('real.txt'))).toBe('real');
        expect((await s.executor.stat(s.at('link.txt')))?.type).toBe('file');
      });

      test('stat reports a link without following it, and a read follows it', async () => {
        const s = await subject();
        await s.file('real.txt', 'real');
        await s.link('link.txt', s.at('real.txt'));
        expect(await s.executor.stat(s.at('link.txt'))).toMatchObject({
          type: 'symlink',
          linkTarget: s.at('real.txt'),
        });
        expect(await s.executor.stat(s.at('real.txt'))).toMatchObject({
          type: 'file',
          linkTarget: null,
        });
        await s.file('folder/inner.txt', '');
        expect((await s.executor.stat(s.at('folder')))?.type).toBe('directory');
        expect(await readText(s.executor, s.at('link.txt'))).toBe('real');
      });

      test('a list is sorted and holds names, not paths', async () => {
        const s = await subject();
        await s.file('d/b', '');
        await s.file('d/a', '');
        await s.file('d/c/inner', '');
        expect(await s.executor.list(s.at('d'))).toEqual(['a', 'b', 'c']);
      });

      test('a copy is recursive, keeps links as links, and creates parents', async () => {
        const s = await subject();
        await s.file('src/one.txt', '1');
        await s.file('src/sub/two.txt', '2');
        await s.link('src/ln', 'one.txt');
        await s.executor.copy(s.at('src'), s.at('out/deep/copy'));
        expect(await s.executor.list(s.at('out/deep/copy'))).toEqual(['ln', 'one.txt', 'sub']);
        expect(await readText(s.executor, s.at('out/deep/copy/sub/two.txt'))).toBe('2');
        expect(await s.executor.stat(s.at('out/deep/copy/ln'))).toMatchObject({
          type: 'symlink',
          linkTarget: 'one.txt',
        });
      });

      test('a copy of a file replaces a file at the target', async () => {
        const s = await subject();
        await s.file('a.txt', 'new');
        await s.file('b.txt', 'old');
        await s.executor.copy(s.at('a.txt'), s.at('b.txt'));
        expect(await readText(s.executor, s.at('b.txt'))).toBe('new');
      });

      test('a move removes the target first, then puts the source in its place', async () => {
        const s = await subject();
        await s.file('w/staged/new.txt', 'new');
        await s.file('w/live/old.txt', 'old');
        await s.executor.move(s.at('w/staged'), s.at('w/live'));
        expect(await s.executor.list(s.at('w/live'))).toEqual(['new.txt']);
        expect(await s.executor.stat(s.at('w/staged'))).toBeNull();
      });

      test('removing a link leaves its target, and removing nothing does nothing', async () => {
        const s = await subject();
        await s.file('real/keep.txt', 'keep');
        await s.link('ln', s.at('real'));
        await s.executor.remove(s.at('ln'));
        expect(await s.executor.stat(s.at('ln'))).toBeNull();
        expect(await readText(s.executor, s.at('real/keep.txt'))).toBe('keep');
        await s.executor.remove(s.at('missing'));
        await s.executor.remove(s.at('real'));
        expect(await s.executor.stat(s.at('real'))).toBeNull();
      });

      test('a path under a file reads and stats as null, and lists as null', async () => {
        const s = await subject();
        await s.file('a.txt', 'a');
        expect(await s.executor.readFile(s.at('a.txt/inner'))).toBeNull();
        expect(await s.executor.stat(s.at('a.txt/inner'))).toBeNull();
        expect(await s.executor.list(s.at('a.txt/inner'))).toBeNull();
      });

      test('a write over a folder rejects with its own error and leaves no temporary file', async () => {
        const s = await subject();
        await s.file('w/dir/inner.txt', '');
        await expect(s.executor.writeFile(s.at('w/dir'), 'x', 0o644)).rejects.toMatchObject({
          code: 'EISDIR',
        });
        expect(await s.executor.list(s.at('w'))).toEqual(['dir']);
        expect(await s.executor.list(s.at('w/dir'))).toEqual(['inner.txt']);
      });

      test('a write under a file rejects', async () => {
        const s = await subject();
        await s.file('a.txt', 'a');
        await expect(s.executor.writeFile(s.at('a.txt/b.txt'), 'x', 0o644)).rejects.toThrow();
        expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
      });

      test('a write sets a mode the umask would clear', async () => {
        const s = await subject();
        await s.executor.writeFile(s.at('open.txt'), 'x', 0o666);
        expect((await s.executor.stat(s.at('open.txt')))?.mode).toBe(0o666);
      });

      test('a copy onto a folder, or of a folder onto a file, rejects', async () => {
        const s = await subject();
        await s.file('src/one.txt', '1');
        await s.file('a.txt', 'a');
        await s.file('live/old.txt', 'old');
        await expect(s.executor.copy(s.at('src'), s.at('live'))).rejects.toThrow();
        await expect(s.executor.copy(s.at('a.txt'), s.at('live'))).rejects.toThrow();
        await expect(s.executor.copy(s.at('src'), s.at('a.txt'))).rejects.toThrow();
        expect(await s.executor.list(s.at('live'))).toEqual(['old.txt']);
        expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
      });

      test('a copy or a move of a missing source rejects, and the move leaves the target', async () => {
        const s = await subject();
        await s.file('live/old.txt', 'old');
        await expect(s.executor.copy(s.at('none'), s.at('out'))).rejects.toThrow();
        await expect(s.executor.move(s.at('none'), s.at('live'))).rejects.toThrow();
        expect(await s.executor.list(s.at('live'))).toEqual(['old.txt']);
      });

      test('a move into a missing folder rejects', async () => {
        const s = await subject();
        await s.file('a.txt', 'a');
        await expect(s.executor.move(s.at('a.txt'), s.at('missing/a.txt'))).rejects.toThrow();
        expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
      });

      test('a relative link target resolves against the link folder, through ../', async () => {
        const s = await subject();
        await s.file('real/a.txt', 'a');
        await s.link('links/a.txt', '../real/./a.txt');
        expect(await readText(s.executor, s.at('links/a.txt'))).toBe('a');
      });

      test('a linked folder in the middle of a path is followed', async () => {
        const s = await subject();
        await s.file('real/sub/a.txt', 'a');
        await s.link('ln', s.at('real'));
        expect(await readText(s.executor, s.at('ln/sub/a.txt'))).toBe('a');
        expect(await s.executor.list(s.at('ln/sub'))).toEqual(['a.txt']);
        expect((await s.executor.stat(s.at('ln/sub/a.txt')))?.type).toBe('file');
        await s.executor.writeFile(s.at('ln/sub/b.txt'), 'b', 0o644);
        expect(await readText(s.executor, s.at('real/sub/b.txt'))).toBe('b');
        expect((await s.executor.stat(s.at('ln')))?.type).toBe('symlink');
      });

      test('a link or a . in the middle of a path is followed', async () => {
        const s = await subject();
        await s.file('x/D/k', 'k');
        await s.link('x/L', 'D');
        expect(await readText(s.executor, s.at('x/L/./k'))).toBe('k');
        expect(await readText(s.executor, s.at('x/L/k'))).toBe('k');
      });

      test('a following stat resolves a relative link from the folder it really sits in', async () => {
        const s = await subject();
        await s.link('cfg', 'dotfiles/config');
        await s.link('dotfiles/config/app/token', '../../secrets/token');
        await s.executor.writeFile(s.at('dotfiles/secrets/token'), 'real', 0o600);
        await s.executor.writeFile(s.at('secrets/token'), 'decoy', 0o644);
        expect(await s.executor.stat(s.at('cfg/app/token'), { follow: true })).toEqual({
          type: 'file',
          mode: 0o600,
          size: 4,
          linkTarget: null,
        });
        expect((await s.executor.stat(s.at('cfg'), { follow: false }))?.type).toBe('symlink');
        await s.link('dangling', 'missing');
        expect(await s.executor.stat(s.at('dangling'), { follow: true })).toBeNull();
      });

      test('a move of a file onto itself leaves it in place', async () => {
        const s = await subject();
        await s.file('w/a.txt', 'a');
        await s.link('w/here', '.');
        await s.executor.move(s.at('w/a.txt'), s.at('w/a.txt'));
        await s.executor.move(s.at('w/a.txt'), s.at('w/here/a.txt'));
        expect(await readText(s.executor, s.at('w/a.txt'))).toBe('a');
      });

      test('a link whose target holds .. is followed as the filesystem resolves it', async () => {
        const s = await subject();
        await s.file('real/a', 'real');
        await s.file('real/deep/x', '');
        await s.file('a', 'decoy');
        await s.link('alias', 'real/deep');
        await s.link('ln', 'alias/../a');
        expect(await readText(s.executor, s.at('ln'))).toBe('real');
      });

      test('a list through a link to a path under a file is null', async () => {
        const s = await subject();
        await s.file('a', 'a');
        await s.link('b', 'a/child');
        expect(await s.executor.list(s.at('b'))).toBeNull();
      });

      test('a write or a copy through a link to a missing folder rejects and creates nothing', async () => {
        const s = await subject();
        await s.file('src.txt', 'x');
        await s.link('alias', 'missing-dir');
        await expect(s.executor.writeFile(s.at('alias/sub/out'), 'x', 0o644)).rejects.toThrow();
        await expect(s.executor.copy(s.at('src.txt'), s.at('alias/sub/out'))).rejects.toThrow();
        expect(await s.executor.stat(s.at('missing-dir'))).toBeNull();
      });

      test('a move onto an ancestor of its source, or into the source, rejects and keeps both', async () => {
        const s = await subject();
        await s.file('p/c/inner.txt', 'inner');
        await s.file('p/keep.txt', 'keep');
        await s.link('alias', s.at('p'));
        await expect(s.executor.move(s.at('p/c'), s.at('p'))).rejects.toThrow();
        await expect(s.executor.move(s.at('alias/c'), s.at('p'))).rejects.toThrow();
        await expect(s.executor.move(s.at('p'), s.at('p/c'))).rejects.toThrow();
        await expect(s.executor.move(s.at('p'), s.at('alias/c/new'))).rejects.toThrow();
        expect(await readText(s.executor, s.at('p/c/inner.txt'))).toBe('inner');
        expect(await readText(s.executor, s.at('p/keep.txt'))).toBe('keep');
        expect(await s.executor.list(s.at('p/c'))).toEqual(['inner.txt']);
      });

      test('a copy of a file onto itself, or of a folder into itself, rejects and changes nothing', async () => {
        const s = await subject();
        await s.file('a.txt', 'a');
        await s.file('src/one.txt', '1');
        await expect(s.executor.copy(s.at('a.txt'), s.at('a.txt'))).rejects.toThrow();
        await expect(s.executor.copy(s.at('src'), s.at('src/copy'))).rejects.toThrow();
        expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
        expect(await s.executor.list(s.at('src'))).toEqual(['one.txt']);
      });

      test('a move between folders rejects and leaves both paths', async () => {
        const s = await subject();
        await s.file('a/source.txt', 'source');
        await s.file('b/target.txt', 'target');
        await expect(s.executor.move(s.at('a/source.txt'), s.at('b/target.txt'))).rejects.toThrow();
        await expect(s.executor.move(s.at('a/source.txt'), s.at('b/new.txt'))).rejects.toThrow();
        expect(await readText(s.executor, s.at('a/source.txt'))).toBe('source');
        expect(await readText(s.executor, s.at('b/target.txt'))).toBe('target');
        expect(await s.executor.list(s.at('b'))).toEqual(['target.txt']);
      });

      test('a move out of a folder onto a name that differs only in case rejects and keeps both', async () => {
        const s = await subject();
        await s.file('w/Parent/child/keep.txt', 'keep');
        await expect(s.executor.move(s.at('w/Parent/child'), s.at('w/parent'))).rejects.toThrow();
        expect(await readText(s.executor, s.at('w/Parent/child/keep.txt'))).toBe('keep');
      });

      test('a move out of a linked folder onto the folder that holds the link rejects and keeps it', async () => {
        const s = await subject();
        await s.file('actual/source/a.txt', 'a');
        await s.file('target/only-copy', 'only');
        await s.link('target/alias', '../actual');
        await expect(
          s.executor.move(s.at('target/alias/source'), s.at('target')),
        ).rejects.toThrow();
        expect(await readText(s.executor, s.at('target/only-copy'))).toBe('only');
        expect(await readText(s.executor, s.at('actual/source/a.txt'))).toBe('a');
      });

      test('a move whose source path runs through a link inside the target folder moves the source in', async () => {
        const s = await subject();
        await s.file('w/x/src', 'src');
        await s.file('w/x/D/d', 'd');
        await s.link('w/x/D/up', '..');
        await s.file('w/x/keep', 'keep');
        await s.file('w/outside', 'outside');
        await s.executor.move(s.at('w/x/D/up/src'), s.at('w/x/D'));
        expect(await readText(s.executor, s.at('w/x/D'))).toBe('src');
        expect(await s.executor.list(s.at('w/x'))).toEqual(['D', 'keep']);
        expect(await readText(s.executor, s.at('w/x/keep'))).toBe('keep');
        expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
      });

      test('a copy and a move whose paths end in . act on the names before it', async () => {
        const s = await subject();
        await s.file('w/x/a', 'a');
        await s.file('w/x/keep', 'keep');
        await s.executor.copy(s.at('w/x/a/.'), s.at('w/x/b/.'));
        expect(await readText(s.executor, s.at('w/x/b'))).toBe('a');
        await s.executor.move(s.at('w/x/b/.'), s.at('w/x/c/.'));
        expect(await readText(s.executor, s.at('w/x/c'))).toBe('a');
        expect(await s.executor.list(s.at('w/x'))).toEqual(['a', 'c', 'keep']);
      });

      test('a move whose target path runs through a link inside the target folder replaces the folder', async () => {
        const s = await subject();
        await s.file('w/x/src', 'src');
        await s.file('w/x/D/d', 'd');
        await s.link('w/x/D/up', '..');
        await s.file('w/x/keep', 'keep');
        await s.file('w/outside', 'outside');
        await s.executor.move(s.at('w/x/src'), s.at('w/x/D/up/D'));
        expect(await readText(s.executor, s.at('w/x/D'))).toBe('src');
        expect(await s.executor.list(s.at('w/x'))).toEqual(['D', 'keep']);
        expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
      });

      test('a move whose target path runs through the target, a link to its own folder, replaces the link', async () => {
        const s = await subject();
        await s.file('w/x/src', 'src');
        await s.link('w/x/A', '.');
        await s.file('w/x/keep', 'keep');
        await s.file('w/outside', 'outside');
        await s.executor.move(s.at('w/x/src'), s.at('w/x/A/A'));
        expect(await readText(s.executor, s.at('w/x/A'))).toBe('src');
        expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'keep']);
        expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
      });

      test('a removal whose path runs through a link inside the folder it names removes the folder whole', async () => {
        const s = await subject();
        await s.file('w/x/D/d', 'd');
        await s.link('w/x/D/up', '..');
        await s.file('w/x/keep', 'keep');
        await s.file('w/outside', 'outside');
        await s.executor.remove(s.at('w/x/D/up/D'));
        expect(await s.executor.list(s.at('w/x'))).toEqual(['keep']);
        expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
      });

      test('a move whose source path runs through the target, a link to its own folder, moves the source in', async () => {
        const s = await subject();
        await s.file('w/x/E/e', 'e');
        await s.link('w/x/A', '.');
        await s.file('w/x/keep', 'keep');
        await s.file('w/outside', 'outside');
        await s.executor.move(s.at('w/x/A/E'), s.at('w/x/A'));
        expect((await s.executor.stat(s.at('w/x/A')))?.type).toBe('directory');
        expect(await readText(s.executor, s.at('w/x/A/e'))).toBe('e');
        expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'keep']);
        expect(await s.executor.list(s.at('w'))).toEqual(['outside', 'x']);
      });

      test('a physical path resolves the folders the filesystem finds and keeps the last part unfollowed', async () => {
        const s = await subject();
        const real = await s.realPath(s.at(''));
        await s.file('deep/skill/SKILL.md', '');
        await s.file('deep/inner/.keep', '');
        await s.link('a/L', '../deep/inner');
        expect(await s.executor.physicalPath(s.at('a/L/skill'))).toBe(`${real}/deep/inner/skill`);
        expect(await s.executor.physicalPath(s.at('a/L'))).toBe(`${real}/a/L`);
        expect(await s.executor.physicalPath(s.at('a/L/'))).toBe(`${real}/a/L`);
        expect(await s.executor.physicalPath(s.at('a/L/none/more'))).toBe(
          `${real}/deep/inner/none/more`,
        );
      });

      test('a physical path that follows names a link at the last part as what it leads to', async () => {
        const s = await subject();
        const real = await s.realPath(s.at(''));
        await s.file('x/D/k', 'k');
        await s.link('x/L', 'D');
        await s.link('x/M', 'L');
        expect(await s.executor.physicalPath(s.at('x/L'), { follow: true })).toBe(`${real}/x/D`);
        expect(await s.executor.physicalPath(s.at('x/M/'), { follow: true })).toBe(`${real}/x/D`);
        expect(await s.executor.physicalPath(s.at('x/D/k'), { follow: true })).toBe(
          `${real}/x/D/k`,
        );
      });

      test('a physical path names a link that leads to nothing as the link, with and without follow', async () => {
        const s = await subject();
        const real = await s.realPath(s.at(''));
        await s.link('x/LN', 'missing');
        expect(await s.executor.physicalPath(s.at('x/LN'))).toBe(`${real}/x/LN`);
        expect(await s.executor.physicalPath(s.at('x/LN'), { follow: true })).toBe(`${real}/x/LN`);
      });

      test('a physical path rejects a loop among the links on the way', async () => {
        const s = await subject();
        await s.link('x/LS', 'LS');
        await expect(s.executor.physicalPath(s.at('x/LS/k'))).rejects.toThrow();
      });

      test('a copy into a folder inside its source rejects before it creates any folder', async () => {
        const s = await subject();
        await s.file('dir/one.txt', '1');
        await expect(s.executor.copy(s.at('dir'), s.at('dir/intermediate/dest'))).rejects.toThrow();
        expect(await s.executor.list(s.at('dir'))).toEqual(['one.txt']);
      });

      test('removing a path under a file does nothing', async () => {
        const s = await subject();
        await s.file('a.txt', 'a');
        await s.executor.remove(s.at('a.txt/inner'));
        expect(await readText(s.executor, s.at('a.txt'))).toBe('a');
      });

      test('a text read keeps a byte order mark', async () => {
        const s = await subject();
        await s.file('bom.txt', '\uFEFFx');
        expect(await readText(s.executor, s.at('bom.txt'))).toBe('\uFEFFx');
      });
    });

    describe('a trailing slash names the last part as written', () => {
      test.each(folderLinks)('stat of x/L/ and x/L//, with %s, says symlink', async (_, add) => {
        const s = await withFolderLink(subject, add);
        expect((await s.executor.stat(s.at('x/L/')))?.type).toBe('symlink');
        expect((await s.executor.stat(s.at('x/L//')))?.type).toBe('symlink');
      });

      test.each(folderLinks)('list of x/L/, with %s, follows the link', async (_, add) => {
        const s = await withFolderLink(subject, add);
        expect(await s.executor.list(s.at('x/L/'))).toEqual(['k']);
      });

      test.each(folderLinks)('physicalPath of x/L/, with %s, names the link', async (_, add) => {
        const s = await withFolderLink(subject, add);
        expect(await s.executor.physicalPath(s.at('x/L/'))).toBe(
          `${await s.realPath(s.at('x'))}/L`,
        );
      });

      test.each(folderLinks)(
        'remove of x/L/, with %s, removes the link and leaves the folder',
        async (_, add) => {
          const s = await withFolderLink(subject, add);
          await s.executor.remove(s.at('x/L/'));
          expect(await s.executor.stat(s.at('x/L'))).toBeNull();
          expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
          expect(await readText(s.executor, s.at('other/D/k'))).toBe('k');
        },
      );

      test.each(['.', '..'])(
        'remove of x/L/, L a link to %s, removes only the link',
        async (target) => {
          const s = await subject();
          await s.file('w/x/sibling', 's');
          await s.file('w/keep', 'keep');
          await s.link('w/x/L', target);
          await s.executor.remove(s.at('w/x/L/'));
          expect(await s.executor.list(s.at('w/x'))).toEqual(['sibling']);
          expect(await s.executor.list(s.at('w'))).toEqual(['keep', 'x']);
        },
      );

      test('x/F/ and x/LF/ read the bytes and stat as file and symlink', async () => {
        const s = await subject();
        await s.file('x/F', 'F');
        await s.link('x/LF', 'F');
        expect(await readText(s.executor, s.at('x/F/'))).toBe('F');
        expect(await readText(s.executor, s.at('x/LF/'))).toBe('F');
        expect((await s.executor.stat(s.at('x/F/')))?.type).toBe('file');
        expect((await s.executor.stat(s.at('x/LF/')))?.type).toBe('symlink');
      });

      test('a list of x/F/ or x/LF/ rejects as for x/F', async () => {
        const s = await subject();
        await s.file('x/F', 'F');
        await s.link('x/LF', 'F');
        await expect(s.executor.list(s.at('x/F/'))).rejects.toThrow();
        await expect(s.executor.list(s.at('x/LF/'))).rejects.toThrow();
      });

      test('a write to x/F/ replaces the file, and one to x/LF/ replaces the link', async () => {
        const s = await subject();
        await s.file('x/F', 'F');
        await s.file('x/G', 'G');
        await s.link('x/LF', 'G');
        await s.executor.writeFile(s.at('x/F/'), 'new F', 0o644);
        await s.executor.writeFile(s.at('x/LF/'), 'new LF', 0o644);
        expect(await readText(s.executor, s.at('x/F'))).toBe('new F');
        expect((await s.executor.stat(s.at('x/LF')))?.type).toBe('file');
        expect(await readText(s.executor, s.at('x/G'))).toBe('G');
      });

      test('a remove of x/F/ or x/LF/ removes it', async () => {
        const s = await subject();
        await s.file('x/F', 'F');
        await s.file('x/G', 'G');
        await s.link('x/LF', 'G');
        await s.executor.remove(s.at('x/F/'));
        await s.executor.remove(s.at('x/LF/'));
        expect(await s.executor.list(s.at('x'))).toEqual(['G']);
      });

      test('a move onto x/E/, a plain folder, replaces it', async () => {
        const s = await subject();
        await s.file('x/y', 'y');
        await s.file('x/E/e', 'e');
        await s.executor.move(s.at('x/y'), s.at('x/E/'));
        expect(await readText(s.executor, s.at('x/E'))).toBe('y');
        expect(await s.executor.list(s.at('x'))).toEqual(['E']);
      });

      test.each(['D', '../other/D'])(
        'a move of a file onto x/L/, L a link to %s, replaces the link and leaves the folder',
        async (target) => {
          const s = await subject();
          await s.file('x/y', 'y');
          await s.file('x/D/k', 'k');
          await s.file('other/D/k', 'k');
          await s.link('x/L', target);
          await s.executor.move(s.at('x/y'), s.at('x/L/'));
          expect(await readText(s.executor, s.at('x/L'))).toBe('y');
          expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
          expect(await readText(s.executor, s.at('other/D/k'))).toBe('k');
        },
      );

      test.each(['D', '../other/D'])(
        'a move of a folder onto x/L/, L a link to %s, replaces the link and leaves the folder',
        async (target) => {
          const s = await subject();
          await s.file('x/E/e', 'e');
          await s.file('x/D/k', 'k');
          await s.file('other/D/k', 'k');
          await s.link('x/L', target);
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
          const s = await subject();
          await s.file('w/x/y', 'y');
          await s.file('w/x/F', 'F');
          await s.file('w/keep', 'keep');
          await s.link('w/x/A', target);
          await s.executor.move(s.at('w/x/y'), s.at('w/x/A/'));
          expect(await s.executor.list(s.at('w/x'))).toEqual(['A', 'F']);
          expect(await readText(s.executor, s.at('w/x/A'))).toBe('y');
          expect(await s.executor.list(s.at('w'))).toEqual(['keep', 'x']);
        },
      );

      test('a move of x/E onto x/B/, B a link to E/inner, keeps inner inside E', async () => {
        const s = await subject();
        await s.file('x/E/inner/i', 'i');
        await s.link('x/B', 'E/inner');
        await s.executor.move(s.at('x/E'), s.at('x/B/'));
        expect(await s.executor.list(s.at('x'))).toEqual(['B']);
        expect(await readText(s.executor, s.at('x/B/inner/i'))).toBe('i');
      });

      test.each(['missing', '../other/missing'])(
        'a move onto x/LN/, LN a link to %s, replaces the link and creates nothing where it pointed',
        async (target) => {
          const s = await subject();
          await s.file('x/y', 'y');
          await s.dir('other');
          await s.link('x/LN', target);
          await s.executor.move(s.at('x/y'), s.at('x/LN/'));
          expect(await readText(s.executor, s.at('x/LN'))).toBe('y');
          expect(await s.executor.list(s.at('x'))).toEqual(['LN']);
          expect(await s.executor.list(s.at('other'))).toEqual([]);
        },
      );

      test.each(['D', '../other/D'])(
        'a move of x/L/, L a link to %s, moves the link and leaves the folder',
        async (target) => {
          const s = await subject();
          await s.file('x/D/k', 'k');
          await s.file('other/D/k', 'k');
          await s.link('x/L', target);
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
        const s = await subject();
        await s.file('x/E/e', 'e');
        await s.link('x/ES', 'E');
        await s.link('x/L', 'E');
        const before = await s.snapshot();
        await s.executor.move(s.at('x/ES'), s.at('x/ES/'));
        await s.executor.move(s.at('x/ES/'), s.at('x/ES'));
        await s.executor.move(s.at('x/L/'), s.at('x/L'));
        expect(await s.snapshot()).toEqual(before);
      });

      test('a copy of x/L/ copies the link as a link', async () => {
        const s = await subject();
        await s.file('x/D/k', 'k');
        await s.link('x/L', 'D');
        await s.executor.copy(s.at('x/L/'), s.at('x/z'));
        expect(await s.executor.stat(s.at('x/z'))).toMatchObject({
          type: 'symlink',
          linkTarget: 'D',
        });
      });

      test('a copy onto x/LF/ or x/LN/ rejects and changes nothing', async () => {
        const s = await subject();
        await s.file('x/y', 'y');
        await s.file('x/F', 'F');
        await s.link('x/LF', 'F');
        await s.link('x/LN', 'missing');
        const before = await s.snapshot();
        await expect(s.executor.copy(s.at('x/y'), s.at('x/LF/'))).rejects.toThrow();
        await expect(s.executor.copy(s.at('x/y'), s.at('x/LN/'))).rejects.toThrow();
        expect(await s.snapshot()).toEqual(before);
      });

      test('a copy onto x/F/ replaces F', async () => {
        const s = await subject();
        await s.file('x/y', 'y');
        await s.file('x/F', 'F');
        await s.executor.copy(s.at('x/y'), s.at('x/F/'));
        expect(await readText(s.executor, s.at('x/F'))).toBe('y');
      });

      test('200 reads of x/La/, La an absolute link to a file, give the bytes every time', async () => {
        const s = await subject();
        for (let i = 0; i < 200; i += 1) {
          await s.file(`${i}/x/F`, 'F');
          await s.link(`${i}/x/La`, s.at(`${i}/x/F`));
          expect(await readText(s.executor, s.at(`${i}/x/La/`))).toBe('F');
        }
      });
    });

    describe('a . part is dropped', () => {
      test('a remove of x/D/. removes D whole', async () => {
        const s = await subject();
        await s.file('x/D/sub/s', 's');
        await s.file('x/keep', 'keep');
        await s.executor.remove(s.at('x/D/.'));
        expect(await s.executor.list(s.at('x'))).toEqual(['keep']);
      });

      test('a remove of x/L/. removes the link', async () => {
        const s = await subject();
        await s.file('x/D/k', 'k');
        await s.link('x/L', 'D');
        await s.executor.remove(s.at('x/L/.'));
        expect(await s.executor.list(s.at('x'))).toEqual(['D']);
        expect(await readText(s.executor, s.at('x/D/k'))).toBe('k');
      });

      test('x/F/. reads as x/F', async () => {
        const s = await subject();
        await s.file('x/F', 'F');
        expect(await readText(s.executor, s.at('x/F/.'))).toBe('F');
      });

      test('a write to x/missing/. writes the file x/missing', async () => {
        const s = await subject();
        await s.dir('x');
        await s.executor.writeFile(s.at('x/missing/.'), 'm', 0o644);
        expect(await readText(s.executor, s.at('x/missing'))).toBe('m');
      });

      test('doubled slashes name the same entry, and physicalPath collapses them', async () => {
        const s = await subject();
        await s.file('x/y/f', 'f');
        expect(await readText(s.executor, `/${s.at('x//y/f')}`)).toBe('f');
        expect(await readText(s.executor, `//${s.at('x/y/f')}`)).toBe('f');
        expect(await s.executor.list(`/${s.at('x//y')}`)).toEqual(['f']);
        expect(await s.executor.physicalPath(`//${s.at('x//y//f')}`)).toBe(
          `${await s.realPath(s.at('x/y'))}/f`,
        );
        await s.executor.writeFile(s.at('x//y//g'), 'g', 0o644);
        expect(await readText(s.executor, s.at('x/y/g'))).toBe('g');
      });
    });

    describe('a .. part rejects in every method and changes nothing', () => {
      const shapes = ['x/D/..', 'x/L/..', 'x/U/..', 'x/a/../b', 'x/F/..', 'x/missing/../F2'];
      test.each(shapes)('%s', async (shape) => {
        const s = await subject();
        await s.file('x/D/k', 'k');
        await s.file('x/F', 'F');
        await s.file('x/F2', 'F2');
        await s.file('x/b', 'b');
        await s.file('x/q', 'q');
        await s.dir('x/a');
        await s.link('x/L', 'D');
        await s.link('x/U', '..');
        const before = await s.snapshot();
        for (const [method, call] of everyMethod(s.executor, s.at(shape), s.at('x/q'))) {
          await expect(call(), method).rejects.toThrow(/^EINVAL: /);
        }
        expect(await s.snapshot()).toEqual(before);
      });

      test('a write or copy through a missing folder and .. creates no folder', async () => {
        const s = await subject();
        await s.file('x/F2', 'F2');
        await s.file('x/src', 'src');
        await s.file('x/y', 'y');
        await s.file('x/D/sub/.keep', '');
        await s.link('x/L', 'D');
        const before = await s.snapshot();
        await expect(s.executor.writeFile(s.at('x/missing/../F2'), 'n', 0o644)).rejects.toThrow();
        await expect(s.executor.copy(s.at('x/src'), s.at('x/missing/../y'))).rejects.toThrow();
        await expect(s.executor.writeFile(s.at('x/L/sub/../k'), 'n', 0o644)).rejects.toThrow();
        expect(await s.snapshot()).toEqual(before);
      });

      test('a move onto x/L/../L rejects and leaves L and y', async () => {
        const s = await subject();
        await s.file('x/y', 'y');
        await s.file('x/D/k', 'k');
        await s.link('x/L', 'D');
        const before = await s.snapshot();
        await expect(s.executor.move(s.at('x/y'), s.at('x/L/../L'))).rejects.toThrow('EINVAL');
        expect(await s.snapshot()).toEqual(before);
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
        const s = await subject();
        await s.file('x/q', 'q');
        const before = await s.snapshot();
        for (const [method, call] of everyMethod(s.executor, path, s.at('x/q'))) {
          await expect(call(), method).rejects.toThrow(/^EINVAL: /);
        }
        expect(await s.snapshot()).toEqual(before);
      });

      test('an unpaired surrogate inside the fixture rejects, and nothing is written', async () => {
        const s = await subject();
        await s.dir('x');
        await expect(s.executor.writeFile(s.at('x/\uD800'), 'x', 0o644)).rejects.toThrow('EINVAL');
        expect(await s.executor.list(s.at('x'))).toEqual([]);
      });

      test('a rejection is a rejected promise, not a throw', async () => {
        const { executor } = await subject();
        const result = executor.readFile('a');
        expect(result).toBeInstanceOf(Promise);
        return expect(result).rejects.toThrow('EINVAL');
      });
    });

    describe("the executor's home", () => {
      test('is the home of the account it acts as, as the path rule gives it', async () => {
        const s = await subject();
        expect(s.executor.home).toBe(s.accountHome);
        expect(resolvePath(s.executor, '~/x')).toBe(`${s.accountHome}/x`);
      });
    });

    describe('odd entries', () => {
      test('names with a newline, tab, leading dash, trailing space or dot, backslash, or glob characters pass through', async () => {
        const s = await subject();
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
        const s = await subject();
        await s.dir('x');
        await s.fifo('x/fifo');
        await expect(s.executor.readFile(s.at('x/fifo'))).rejects.toThrow();
        expect((await s.executor.stat(s.at('x/fifo')))?.type).toBe('other');
      });

      test('a physical path of either of two hard links to one file names the link it was given', async () => {
        const s = await subject();
        for (let i = 0; i < 200; i++) {
          await s.file(`${i}/x/a`, 'a');
          await s.hardLink(`${i}/x/b`, `${i}/x/a`);
          const x = await s.realPath(s.at(`${i}/x`));
          expect(await s.executor.physicalPath(s.at(`${i}/x/a`))).toBe(`${x}/a`);
          expect(await s.executor.physicalPath(s.at(`${i}/x/b`))).toBe(`${x}/b`);
        }
      });

      test('a link to itself and a loop of links: following rejects, stat and physicalPath name the link, remove removes it', async () => {
        const s = await subject();
        const real = await s.realPath(s.at(''));
        await s.link('x/LS', 'LS');
        await s.link('x/P', 'Q');
        await s.link('x/Q', 'P');
        for (const name of ['LS', 'P']) {
          await expect(s.executor.readFile(s.at(`x/${name}`))).rejects.toThrow('ELOOP');
          await expect(s.executor.list(s.at(`x/${name}`))).rejects.toThrow('ELOOP');
          await expect(s.executor.stat(s.at(`x/${name}`), { follow: true })).rejects.toThrow(
            'ELOOP',
          );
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
        const s = await subject();
        const name = 'n'.repeat(255);
        await s.executor.writeFile(s.at(`x/${name}`), 'long', 0o644);
        expect(await readText(s.executor, s.at(`x/${name}`))).toBe('long');
        expect(await s.executor.list(s.at('x'))).toEqual([name]);
      });

      test('a name over 255 bytes, or a path over the limit, rejects', async () => {
        const s = await subject();
        await s.dir('x');
        await expect(
          s.executor.writeFile(s.at(`x/${'n'.repeat(256)}`), 'x', 0o644),
        ).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
        await expect(s.executor.readFile(s.at(`x/${'d/'.repeat(3000)}f`))).rejects.toMatchObject({
          code: 'ENAMETOOLONG',
        });
        expect(await s.executor.list(s.at('x'))).toEqual([]);
      });

      test('a move between two hard links to one file in one folder leaves both names', async () => {
        const s = await subject();
        await s.file('x/a', 'a');
        await s.hardLink('x/b', 'x/a');
        await s.executor.move(s.at('x/a'), s.at('x/b'));
        expect(await s.executor.list(s.at('x'))).toEqual(['a', 'b']);
      });

      test('a move between hard links in two folders rejects as a move between folders', async () => {
        const s = await subject();
        await s.file('x/a', 'a');
        await s.dir('y');
        await s.hardLink('y/b', 'x/a');
        await expect(s.executor.move(s.at('x/a'), s.at('y/b'))).rejects.toThrow('same folder');
        expect(await s.executor.list(s.at('x'))).toEqual(['a']);
        expect(await s.executor.list(s.at('y'))).toEqual(['b']);
      });

      test('a write or a copy onto a hard-linked file leaves the other name its old content', async () => {
        const s = await subject();
        await s.file('x/a', 'old');
        await s.file('x/src', 'copied');
        await s.hardLink('x/b', 'x/a');
        await s.hardLink('x/c', 'x/a');
        await s.executor.writeFile(s.at('x/a'), 'written', 0o644);
        await s.executor.copy(s.at('x/src'), s.at('x/b'));
        expect(await readText(s.executor, s.at('x/a'))).toBe('written');
        expect(await readText(s.executor, s.at('x/b'))).toBe('copied');
        expect(await readText(s.executor, s.at('x/c'))).toBe('old');
      });
    });

    describe('spellings on a volume that ignores the difference', () => {
      test('a move onto a name that differs only in case changes nothing', async (context) => {
        const s = await subject();
        await s.dir('x');
        if (!(await ignoresDifference(s, 'x', 'a', 'A'))) {
          context.skip('the volume keeps case apart');
        }
        const before = await s.snapshot();
        await s.executor.move(s.at('x/a'), s.at('x/A'));
        expect(await s.snapshot()).toEqual(before);
      });

      test.for([
        ['case', 'Stored', 'sTORED'],
        ['Unicode form', 'caf\u00e9', 'cafe\u0301'],
      ] as const)(
        'physicalPath gives the stored spelling of a file and a folder that differ in %s',
        async ([, stored, other], context) => {
          const s = await subject();
          await s.dir('x');
          if (
            !(await ignoresDifference(s, 'x', stored, other)) ||
            (await s.realPath(s.at(`x/${other}`))) !== (await s.realPath(s.at(`x/${stored}`)))
          ) {
            context.skip(
              'the volume keeps the spellings apart, or its real path keeps the given one',
            );
          }
          await s.dir(`y/${stored}`);
          const x = await s.realPath(s.at('x'));
          expect(await s.executor.physicalPath(s.at(`x/${other}`))).toBe(`${x}/${stored}`);
          expect(await s.executor.physicalPath(s.at(`y/${other}`))).toBe(
            `${await s.realPath(s.at('y'))}/${stored}`,
          );
        },
      );
    });
    describe('programs', () => {
      test('a program runs in the given folder', async () => {
        const s = await subject();
        expect((await s.executor.run('/bin/pwd', ['-P'], { cwd: s.home }))?.stdout.trim()).toBe(
          await s.realPath(s.home),
        );
      });

      test('a program reads the given input and reports its exit code and output', async () => {
        const s = await subject();
        expect(await s.executor.run('/bin/cat', [], { input: 'in' })).toEqual({
          code: 0,
          stdout: 'in',
          stderr: '',
        });
        expect(await s.executor.run('/bin/sh', ['-c', 'echo e >&2; exit 3'])).toEqual({
          code: 3,
          stdout: '',
          stderr: 'e\n',
        });
      });

      test('the arguments reach the program exactly as given', async () => {
        const s = await subject();
        const args = ['a b', '', '$HOME', "it's", '*', 'line\nbreak', '-n'];
        const result = await s.executor.run('/bin/sh', ['-c', 'printf "%s|" "$@"', 'sh', ...args]);
        expect(result?.stdout).toBe(`${args.join('|')}|`);
      });

      test('a program sees the home, ~/.local/bin first on its PATH, and the given variables', async () => {
        const s = await subject();
        const env = { EXTRA: 'x', PATH: '/usr/bin:/bin' };
        const lines = (await s.executor.run('/usr/bin/env', [], { env }))?.stdout.split('\n');
        expect(lines).toEqual(
          expect.arrayContaining([
            'EXTRA=x',
            `HOME=${s.accountHome}`,
            `PATH=${s.accountHome}/.local/bin:/usr/bin:/bin`,
          ]),
        );
      });

      test('a working folder and a program given as a path go through the rule', async () => {
        const s = await subject();
        for (const cwd of ['', 'rel', '~/w', '/a/../b']) {
          await expect(s.executor.run('/bin/pwd', [], { cwd })).rejects.toThrow(/^EINVAL: /);
        }
        await expect(s.executor.run('bin/sh', [])).rejects.toThrow(/^EINVAL: /);
        await expect(s.executor.run('/opt/../sh', [])).rejects.toThrow(/^EINVAL: /);
        const ran = await s.executor.run('//bin/./sh', ['-c', 'pwd -P'], { cwd: `${s.home}//` });
        expect(ran?.stdout.trim()).toBe(await s.realPath(s.home));
        expect((await s.executor.run('/bin/echo', ['../a']))?.stdout).toBe('../a\n');
      });

      test('a program that is not installed resolves undefined', async () => {
        const s = await subject();
        expect(await s.executor.run('handspike-no-such-program', [])).toBeUndefined();
      });

      test('a program a signal ends exits with 128 plus the signal number', async () => {
        const s = await subject();
        expect((await s.executor.run('/bin/sh', ['-c', 'kill -9 $$']))?.code).toBe(137);
      });

      test('a cancelled run ends its program and resolves with the exit code it ends with', async () => {
        const s = await subject();
        const running = s.executor.run('/bin/sleep', ['30']);
        const closed = (async () => {
          await sleep(50);
          await s.close();
        })();
        expect((await running)?.code).toBeGreaterThan(0);
        await closed;
      });
    });
  });
}
