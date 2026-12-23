import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { backupDirFor, createBackup } from './backup.js';
import { scriptedExecutor } from './scripted.js';

/**
 * A home and a folder outside it, each two folders below the temporary folder, so that a `..` or a
 * link followed by mistake still lands inside it. The backup folder is `~/backups`.
 */
function setup(): { home: string; outside: string; backup: ReturnType<typeof createBackup> } {
  const root = makeScratchDirectory('backup');
  const home = `${root}/fixture/home`;
  const outside = `${root}/fixture/outside`;
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  return {
    home,
    outside,
    backup: createBackup(scriptedExecutor(home), join(home, 'backups')),
  };
}

test('the backup folder of a run is under the home state folder, named for when it starts, without a colon', () => {
  expect(backupDirFor('/home/user', new Date('2026-01-02T03:04:05.678Z'))).toBe(
    '/home/user/.local/state/handspike/backups/2026-01-02T03-04-05-678Z',
  );
});

test('a path in the home is saved under home/ and resolves as ~/', async () => {
  const { home, backup } = setup();
  writeFileSync(join(home, '.zshrc'), 'old');
  expect(await backup.backup('~/.zshrc')).toBe('~/backups/home/.zshrc');
  expect(readFileSync(join(home, 'backups/home/.zshrc'), 'utf8')).toBe('old');
  writeFileSync(join(home, '.bashrc'), 'b');
  expect(await backup.backup(join(home, '.bashrc'))).toBe('~/backups/home/.bashrc');
});

test('a path outside the home is saved under root/, by its real path, and resolves as an absolute path', async () => {
  const { home, outside, backup } = setup();
  writeFileSync(join(outside, 'conf'), 'x');
  const target = join(home, 'backups/root', realpathSync(outside).slice(1), 'conf');
  expect(await backup.backup(join(outside, 'conf'))).toBe(`~/${target.slice(home.length + 1)}`);
  expect(readFileSync(target, 'utf8')).toBe('x');
});

test('clearing a path the run created never reaches through a link the copy kept', async () => {
  const { home, outside, backup } = setup();
  mkdirSync(join(home, 'a/sub'), { recursive: true });
  expect(await backup.backup('~/a/sub/x')).toBeNull();
  // During the run, the folder becomes a link to somewhere outside, which holds an x of its own.
  rmSync(join(home, 'a/sub'), { recursive: true });
  writeFileSync(join(outside, 'x'), 'precious');
  symlinkSync(outside, join(home, 'a/sub'));
  await backup.backup('~/a');
  expect(readFileSync(join(outside, 'x'), 'utf8')).toBe('precious');
});

test('clearing a path the run created never reaches through a link inside the copy', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'a/sub'), { recursive: true });
  mkdirSync(join(home, 'a/other'), { recursive: true });
  writeFileSync(join(home, 'a/other/x'), 'kept');
  expect(await backup.backup('~/a/sub/x')).toBeNull();
  // During the run, the folder becomes a relative link to a sibling, which holds an x of its own.
  rmSync(join(home, 'a/sub'), { recursive: true });
  symlinkSync('other', join(home, 'a/sub'));
  await backup.backup('~/a');
  expect(readFileSync(join(home, 'backups/home/a/other/x'), 'utf8')).toBe('kept');
});

test('a path backed up once keeps what was there before the run', async () => {
  const { home, backup } = setup();
  writeFileSync(join(home, 'f'), 'first');
  await backup.backup('~/f');
  writeFileSync(join(home, 'f'), 'second');
  expect(await backup.backup('~/f')).toBe('~/backups/home/f');
  expect(readFileSync(join(home, 'backups/home/f'), 'utf8')).toBe('first');
});

test('a path absent the first time stays absent, even once the run creates it', async () => {
  const { home, backup } = setup();
  expect(await backup.backup('~/new')).toBeNull();
  writeFileSync(join(home, 'new'), 'made by the run');
  expect(await backup.backup('~/new')).toBeNull();
  expect(existsSync(join(home, 'backups/home/new'))).toBe(false);
});

test('a folder backed up later skips what the run created in it after finding it absent', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 's'));
  writeFileSync(join(home, 's/old'), 'old');
  expect(await backup.backup('~/s/new')).toBeNull();
  writeFileSync(join(home, 's/new'), 'new');
  expect(await backup.backup('~/s')).toBe('~/backups/home/s');
  expect(readdirSync(join(home, 'backups/home/s'))).toEqual(['old']);
});

test('a creation refused because an entry is there leaves the entry to be saved by the next change', async () => {
  const { home, backup } = setup();
  const path = join(home, 'settings');
  writeFileSync(path, 'theirs', { mode: 0o600 });
  await expect(
    backup.changeWithBackup(path, null, { content: 'ours', mode: 0o600 }),
  ).rejects.toMatchObject({ code: 'ECHANGED' });
  const expected = { sha256: sha256('theirs'), mode: 0o600 };
  expect(await backup.changeWithBackup(path, expected, { content: 'ours', mode: 0o600 })).toBe(
    '~/backups/home/settings',
  );
  expect(readFileSync(join(home, 'backups/home/settings'), 'utf8')).toBe('theirs');
});

test('a path under a folder that was absent resolves null', async () => {
  const { home, backup } = setup();
  expect(await backup.backup('~/d')).toBeNull();
  mkdirSync(join(home, 'd'));
  writeFileSync(join(home, 'd/f'), 'x');
  expect(await backup.backup('~/d/f')).toBeNull();
});

test('a path inside a folder already saved resolves where it was saved, or null when it was not there', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 's'));
  writeFileSync(join(home, 's/old'), 'old');
  await backup.backup('~/s');
  writeFileSync(join(home, 's/later'), 'later');
  expect(await backup.backup('~/s/old')).toBe('~/backups/home/s/old');
  expect(await backup.backup('~/s/later')).toBeNull();
});

test('backing up a folder never overwrites a file inside it saved earlier', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 's'));
  writeFileSync(join(home, 's/a'), 'before');
  writeFileSync(join(home, 's/b'), 'b');
  await backup.backup('~/s/a');
  writeFileSync(join(home, 's/a'), 'edited');
  await backup.backup('~/s/');
  expect(readFileSync(join(home, 'backups/home/s/a'), 'utf8')).toBe('before');
  expect(readFileSync(join(home, 'backups/home/s/b'), 'utf8')).toBe('b');
});

test('a backup that would put a link where a folder was saved rejects', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'real'));
  mkdirSync(join(home, 's/c'), { recursive: true });
  writeFileSync(join(home, 's/c/f'), 'x');
  await backup.backup('~/s/c/f');
  expect(lstatSync(join(home, 'backups/home/s/c')).isDirectory()).toBe(true);
  // The run replaces the folder with a link before backing up the folder that holds it.
  rmSync(join(home, 's/c'), { recursive: true });
  symlinkSync(join(home, 'real'), join(home, 's/c'));
  await expect(backup.backup('~/s')).rejects.toThrow(
    '~/s/c: the backup already holds a different kind of thing there',
  );
});

test('a link and the folder it reaches are each saved by their own name on disk', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'real'));
  writeFileSync(join(home, 'real/f'), 'x');
  symlinkSync(join(home, 'real'), join(home, 'link'));
  expect(await backup.backup('~/link/f')).toBe('~/backups/home/real/f');
  expect(await backup.backup('~/link')).toBe('~/backups/home/link');
  expect(lstatSync(join(home, 'backups/home/link')).isSymbolicLink()).toBe(true);
});

test('each backup keeps its own record of what it saved', async () => {
  const { home } = setup();
  const executor = scriptedExecutor(home);
  writeFileSync(join(home, 'f'), 'first');
  await createBackup(executor, join(home, 'one')).backup('~/f');
  writeFileSync(join(home, 'f'), 'second');
  expect(await createBackup(executor, join(home, 'two')).backup('~/f')).toBe('~/two/home/f');
  expect(readFileSync(join(home, 'two/home/f'), 'utf8')).toBe('second');
});

test.each(['', 'a/b', './a', '../a', '~user/a', '~/..', '~/sub/f/..', '/a/../b'])(
  'a path of %j that fails the rule rejects and records nothing',
  async (path) => {
    const { home, backup } = setup();
    mkdirSync(join(home, 'sub'));
    writeFileSync(join(home, 'sub/g'), 'g');
    await expect(backup.backup(path)).rejects.toThrow(/^EINVAL: /);
    expect(existsSync(join(home, 'backups'))).toBe(false);
    expect(await backup.backup('~/sub/g')).toBe('~/backups/home/sub/g');
  },
);

test('a backup folder that fails the rule throws when the backup is made', () => {
  const { home } = setup();
  expect(() => createBackup(scriptedExecutor(home), 'backups')).toThrow(/^EINVAL: /);
  expect(() => createBackup(scriptedExecutor(home), `${home}/a/../b`)).toThrow(/^EINVAL: /);
});

test('a backup folder written with doubled and trailing slashes is reported as the rule gives it', async () => {
  const { home } = setup();
  writeFileSync(join(home, 'f'), 'f');
  const backup = createBackup(scriptedExecutor(home), `${home}//backups/`);
  expect(await backup.backup('~/f')).toBe('~/backups/home/f');
});

test('a path with a trailing . is the path, and is saved once', async () => {
  const { home, backup } = setup();
  writeFileSync(join(home, 'f'), 'first');
  expect(await backup.backup(`${home}/f/.`)).toBe('~/backups/home/f');
  writeFileSync(join(home, 'f'), 'second');
  expect(await backup.backup('~/f')).toBe('~/backups/home/f');
  expect(readFileSync(join(home, 'backups/home/f'), 'utf8')).toBe('first');
});

test('a link written with a trailing slash is saved as the link, and its folder stays when it is removed', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'x/D'), { recursive: true });
  writeFileSync(join(home, 'x/D/k'), 'k');
  symlinkSync('D', join(home, 'x/L'));
  expect(await backup.backup('~/x/L/')).toBe('~/backups/home/x/L');
  expect(lstatSync(join(home, 'backups/home/x/L')).isSymbolicLink()).toBe(true);
  await scriptedExecutor(home).remove(`${home}/x/L/`);
  expect(existsSync(join(home, 'x/L'))).toBe(false);
  expect(readFileSync(join(home, 'x/D/k'), 'utf8')).toBe('k');
});

test('with a home that is a link, a ~/ path is saved under home/', async () => {
  const { outside } = setup();
  mkdirSync(join(outside, 'real'));
  writeFileSync(join(outside, 'real/f'), 'f');
  symlinkSync('real', join(outside, 'linked'));
  const backup = createBackup(scriptedExecutor(join(outside, 'linked')), join(outside, 'bk'));
  expect(await backup.backup('~/f')).toBe(`${outside}/bk/home/f`);
  expect(readFileSync(join(outside, 'bk/home/f'), 'utf8')).toBe('f');
});

test('with a home given with a trailing slash, a backup in the home is reported as ~/', async () => {
  const { home } = setup();
  writeFileSync(join(home, 'f'), 'f');
  const backup = createBackup(scriptedExecutor(`${home}/`), join(home, 'backups'));
  expect(await backup.backup('~/f')).toBe('~/backups/home/f');
});

test('with a home of /, every path is saved under home/', async () => {
  const { outside } = setup();
  writeFileSync(join(outside, 'f'), 'f');
  const real = realpathSync(outside);
  const backup = createBackup(scriptedExecutor('/'), join(outside, 'bk'));
  expect(await backup.backup(join(outside, 'f'))).toBe(`~${outside}/bk/home${real}/f`);
  expect(readFileSync(join(outside, `bk/home${real}/f`), 'utf8')).toBe('f');
});

test('~ itself is saved under home/ when the backup folder is outside the home', async () => {
  const { home, outside } = setup();
  writeFileSync(join(home, 'f'), 'f');
  const backup = createBackup(scriptedExecutor(home), join(outside, 'bk'));
  expect(await backup.backup('~')).toBe(`${outside}/bk/home`);
  expect(readFileSync(join(outside, 'bk/home/f'), 'utf8')).toBe('f');
});

test('a path that holds the backup folder rejects before anything is copied or recorded', async () => {
  const { home, backup } = setup();
  writeFileSync(join(home, 'f'), 'f');
  await expect(backup.backup('~')).rejects.toThrow('holds the backup folder');
  await expect(backup.backup('~/')).rejects.toThrow('holds the backup folder');
  expect(existsSync(join(home, 'backups'))).toBe(false);
  expect(await backup.backup('~/f')).toBe('~/backups/home/f');
});

test('a folder beside the home whose name starts with the home name is saved under root/', async () => {
  const { home, outside } = setup();
  mkdirSync(`${home}2`);
  writeFileSync(`${home}2/f`, 'f');
  const backup = createBackup(scriptedExecutor(home), join(outside, 'bk'));
  const real = realpathSync(`${home}2`);
  expect(await backup.backup(`${home}2/f`)).toBe(`${outside}/bk/root${real}/f`);
});

test('a folder copied into the backup does not keep a file the run created inside a folder in it', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'd/sub'), { recursive: true });
  writeFileSync(join(home, 'd/y'), 'y');
  await backup.backup('~/d/y');
  expect(await backup.backup('~/d/sub/x')).toBeNull();
  writeFileSync(join(home, 'd/sub/x'), 'made by the run');
  await backup.backup('~/d');
  expect(readdirSync(join(home, 'backups/home/d/sub'))).toEqual([]);
});

test('clearing what the run created never reaches through a link into a path saved earlier', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'e'));
  writeFileSync(join(home, 'e/x'), 'saved');
  mkdirSync(join(home, 'd'));
  await backup.backup('~/e');
  expect(await backup.backup('~/d/L/x')).toBeNull();
  symlinkSync('../e', join(home, 'd/L'));
  await backup.backup('~/d');
  expect(readFileSync(join(home, 'backups/home/e/x'), 'utf8')).toBe('saved');
});

/** Whether the volume under `folder` finds `b` when `a` exists, and its real path gives `a`. */
function foldsSpelling(folder: string, a: string, b: string): boolean {
  const probe = `${folder}/.probe-${a}`;
  writeFileSync(probe, '');
  try {
    return realpathSync(`${folder}/.probe-${b}`) === realpathSync(probe);
  } catch {
    return false;
  } finally {
    rmSync(probe);
  }
}

test.for([
  ['case', 'Note', 'nOTE'],
  ['Unicode form', 'caf\u00e9', 'cafe\u0301'],
] as const)(
  'two spellings of a file that differ in %s make one backup',
  async ([, a, b], context) => {
    const { home, backup } = setup();
    if (!foldsSpelling(home, a, b)) {
      context.skip('the volume keeps the spellings apart, or its real path keeps the given one');
    }
    writeFileSync(join(home, a), 'first');
    expect(await backup.backup(`~/${a}`)).toBe(`~/backups/home/${a}`);
    writeFileSync(join(home, a), 'second');
    expect(await backup.backup(`~/${b}`)).toBe(`~/backups/home/${a}`);
    expect(readFileSync(join(home, `backups/home/${a}`), 'utf8')).toBe('first');
  },
);

test.for(['a file', 'a link'])(
  'a folder backed up after %s in it was saved, removed, and found absent in another case keeps the saved one',
  async (kind, context) => {
    const { home, backup } = setup();
    if (!foldsSpelling(home, 'x', 'X')) {
      context.skip('the volume keeps case apart');
    }
    mkdirSync(join(home, 'dir'));
    writeFileSync(join(home, 'dir/other'), 'o');
    if (kind === 'a file') {
      writeFileSync(join(home, 'dir/x'), 'precious');
    } else {
      symlinkSync('other', join(home, 'dir/x'));
    }
    await backup.backup('~/dir/x');
    rmSync(join(home, 'dir/x'));
    expect(await backup.backup('~/dir/X')).toBeNull();
    await backup.backup('~/dir');
    expect(readdirSync(join(home, 'backups/home/dir')).toSorted()).toEqual(['other', 'x']);
  },
);
