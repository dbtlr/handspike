import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { sha256 } from '@handspike/engine/capture/files.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import { runOperations } from '@handspike/engine/formula/run.js';
import { ok, fileTools } from '@handspike/engine/formulas/adoption/fixtures.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { accessFormulas, readAuthorizedKeys } from './formulas.js';

function fixture() {
  const home = makeScratchDirectory('key-file');
  const executor = scriptedExecutor(home, {
    '/bin/mkdir': fileTools((path) => path).mkdir!,
    '/usr/bin/stat': () => ok('extra'),
  });
  const folder = join(home, '.ssh');
  const file = join(folder, 'authorized_keys');
  const read = () => readAuthorizedKeys(executor, 'extra', 'linux');
  const backupDir = join(home, 'backups');
  const write = async (before: Awaited<ReturnType<typeof read>>['before'], content: string) => {
    const result = await runOperations(
      {
        backupDir,
        executor,
        formulas: accessFormulas,
        secrets: [],
        starting: async () => {},
      },
      [
        {
          formula: 'access.device-keys',
          formulaVersion: 1,
          id: 'access.device-keys:extra',
          inputs: { account: 'extra', before, content, system: 'linux' },
          requires: [],
        },
      ],
    );
    return result[0];
  };
  return { backup: join(backupDir, 'home', '.ssh', 'authorized_keys'), file, folder, read, write };
}

test('a guarded replacement preserves local permissions and backs up only the reviewed file', async () => {
  const f = fixture();
  mkdirSync(f.folder, { mode: 0o755 });
  writeFileSync(f.file, '# original\n', { mode: 0o644 });
  const { before } = await f.read();
  writeFileSync(f.file, '# concurrent edit\n');
  expect(await f.write(before, '# new\n')).toMatchObject({ status: 'failed' });
  expect(readFileSync(f.file, 'utf8')).toBe('# concurrent edit\n');
  expect(await f.write((await f.read()).before, '# new\n')).toMatchObject({ status: 'completed' });
  expect(readFileSync(f.backup, 'utf8')).toBe('# concurrent edit\n');
  expect(await f.read()).toMatchObject({ before: { file: { mode: 0o644 } }, text: '# new\n' });
});

test('new files are private and a link introduced after approval cannot redirect a write', async () => {
  const f = fixture();
  expect(await f.write((await f.read()).before, '# first\n')).toMatchObject({
    status: 'completed',
  });
  expect(await f.read()).toMatchObject({ before: { file: { mode: 0o600 }, folder: 0o700 } });
  const other = fixture();
  const absent = (await other.read()).before;
  symlinkSync(f.folder, other.folder);
  await expect(other.read()).rejects.toThrow(/\.ssh/u);
  expect(await other.write(absent, '')).toMatchObject({ status: 'failed' });
  expect(readFileSync(f.file, 'utf8')).toBe('# first\n');
});

test('a key file that an interrupted removal left aside is never read as no keys', async () => {
  const f = fixture();
  const folder = join(f.folder, `.handspike-${sha256('authorized_keys').slice(0, 16)}-abc123`);
  mkdirSync(folder, { mode: 0o700, recursive: true });
  const original = join(folder, 'original');
  writeFileSync(original, '# holds a key to revoke\n', { mode: 0o600 });
  await expect(f.read()).rejects.toThrow(original);
  expect(await f.write({ file: null, folder: 0o700 }, '# new\n')).toMatchObject({
    detail: expect.stringContaining(original),
    status: 'failed',
  });
  expect(readFileSync(original, 'utf8')).toBe('# holds a key to revoke\n');
});

test('a second OpenSSH authorization file leaves access with the operator', async () => {
  const f = fixture();
  mkdirSync(f.folder, { mode: 0o700 });
  writeFileSync(join(f.folder, 'authorized_keys2'), '# independently managed');
  await expect(f.read()).rejects.toThrow(/authorized_keys2/u);
});
