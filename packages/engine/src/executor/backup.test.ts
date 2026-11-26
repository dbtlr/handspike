import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { createBackup } from './backup.js';
import { scriptedExecutor } from './scripted.js';

function setup(): { home: string; outside: string; backup: ReturnType<typeof createBackup> } {
  const home = mkdtempSync(join(tmpdir(), 'handspike-backup-'));
  const outside = mkdtempSync(join(tmpdir(), 'handspike-outside-'));
  return {
    home,
    outside,
    backup: createBackup(scriptedExecutor(home), join(home, 'backups')),
  };
}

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

/**
 * A home holding `~/link`, a link to a folder outside it, so `<home>/link/../skill` names the
 * outside folder `skill` and not `~/skill`, though the two read the same as text.
 */
function linkedSkill() {
  const s = setup();
  mkdirSync(join(s.outside, 'sub'));
  mkdirSync(join(s.outside, 'skill'));
  writeFileSync(join(s.outside, 'skill/a'), 'linked');
  symlinkSync(join(s.outside, 'sub'), join(s.home, 'link'));
  const linkedTarget = join(s.home, 'backups/root', realpathSync(s.outside).slice(1), 'skill');
  return { ...s, linked: `${s.home}/link/../skill`, linkedTarget };
}

test('a folder reached through a link and .. gets its own backup beside a ~/ path that reads the same', async () => {
  const { home, backup, linked, linkedTarget } = linkedSkill();
  mkdirSync(join(home, 'skill'));
  writeFileSync(join(home, 'skill/a'), 'unrelated');
  expect(await backup.backup('~/skill')).toBe('~/backups/home/skill');
  expect(await backup.backup(linked)).toBe(`~/${linkedTarget.slice(home.length + 1)}`);
  expect(readFileSync(join(home, 'backups/home/skill/a'), 'utf8')).toBe('unrelated');
  expect(readFileSync(join(linkedTarget, 'a'), 'utf8')).toBe('linked');
});

test('a folder reached through a link and .. is saved though a ~/ path that reads the same was absent', async () => {
  const { home, backup, linked, linkedTarget } = linkedSkill();
  expect(await backup.backup('~/skill')).toBeNull();
  expect(await backup.backup(linked)).toBe(`~/${linkedTarget.slice(home.length + 1)}`);
  expect(readFileSync(join(linkedTarget, 'a'), 'utf8')).toBe('linked');
});

test('a path with .. below a folder that does not exist rejects, since nothing on disk names it', async () => {
  const { backup } = setup();
  await expect(backup.backup('/nowhere-handspike/../etc')).rejects.toThrow('EINVAL');
});
