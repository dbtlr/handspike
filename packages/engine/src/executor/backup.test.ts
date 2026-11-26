import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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

test('a path outside the home is saved under root/ and resolves as an absolute path', async () => {
  const { home, outside, backup } = setup();
  writeFileSync(join(outside, 'conf'), 'x');
  const target = join(home, 'backups/root', outside.slice(1), 'conf');
  expect(await backup.backup(join(outside, 'conf'))).toBe(`~/${target.slice(home.length + 1)}`);
  expect(readFileSync(target, 'utf8')).toBe('x');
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

test('a backup that would put a folder where a link was saved rejects', async () => {
  const { home, backup } = setup();
  mkdirSync(join(home, 'real'));
  writeFileSync(join(home, 'real/f'), 'x');
  symlinkSync(join(home, 'real'), join(home, 'link'));
  await backup.backup('~/link/f');
  expect(lstatSync(join(home, 'backups/home/link')).isDirectory()).toBe(true);
  await expect(backup.backup('~/link')).rejects.toThrow(
    '~/link: the backup already holds a different kind of thing there',
  );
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

test('a folder reached through a link and .. is saved from where the filesystem finds it, even merged into an earlier backup', async () => {
  const { home, outside, backup } = setup();
  mkdirSync(join(outside, 'sub'));
  mkdirSync(join(outside, 'skill'));
  writeFileSync(join(outside, 'skill/a'), 'linked a');
  writeFileSync(join(outside, 'skill/b'), 'linked b');
  symlinkSync(join(outside, 'sub'), join(home, 'link'));
  mkdirSync(join(home, 'skill'));
  writeFileSync(join(home, 'skill/a'), 'unrelated a');
  writeFileSync(join(home, 'skill/b'), 'unrelated b');
  expect(await backup.backup(`${home}/link/../skill/a`)).toBe('~/backups/home/skill/a');
  expect(await backup.backup(`${home}/link/../skill`)).toBe('~/backups/home/skill');
  expect(readFileSync(join(home, 'backups/home/skill/a'), 'utf8')).toBe('linked a');
  expect(readFileSync(join(home, 'backups/home/skill/b'), 'utf8')).toBe('linked b');
});
