import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { Executor } from '../../executor/executor.js';
import { operation } from '../../formula/formula.js';
import { accessAuthorizedKeys } from './authorized-keys.js';
import { fileTools, rootedExecutor, runWith } from './fixtures.js';

const keys = ['ssh-ed25519 AAAAC3Nza-hub hub@example.com', 'ssh-ed25519 AAAAC3Nza-spare spare'];
const content = `${keys.join('\n')}\n`;

function fixture() {
  const root = makeScratchDirectory('authorized-keys');
  const executor = rootedExecutor(
    root,
    fileTools((path) => path),
  );
  const ssh = join(executor.home, '.ssh');
  const file = join(ssh, 'authorized_keys');
  const op = operation(accessAuthorizedKeys, { keys });
  const run = () => runWith(executor, [op], join(root, 'backups'));
  return { executor, file, op, root, run, ssh };
}

test('access.authorized-keys is the Hub’s SSH access, named for the file', () => {
  const { op } = fixture();
  expect(op.id).toBe('access.authorized-keys:~/.ssh/authorized_keys');
  expect([accessAuthorizedKeys.privilege, accessAuthorizedKeys.version]).toEqual(['ssh-access', 1]);
  expect(() => operation(accessAuthorizedKeys, { keys: [] })).toThrow();
  expect(() => operation(accessAuthorizedKeys, { keys: ['a\nb'] })).toThrow();
  expect(() => operation(accessAuthorizedKeys, { keys: [''] })).toThrow();
});

test('a missing folder and file are made, with modes 0700 and 0600, holding exactly the keys', async () => {
  const { file, run, ssh } = fixture();
  expect(await run()).toEqual([expect.objectContaining({ status: 'completed' })]);
  expect(statSync(ssh).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, 'utf8')).toBe(content);
});

test('the file and folder as desired hold, and nothing runs', async () => {
  const { executor, file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
  const [result] = await run();
  expect(result).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([]);
});

test('other keys are replaced whole, backed up first, and loose modes are tightened', async () => {
  const { file, run, ssh } = fixture();
  mkdirSync(ssh);
  chmodSync(ssh, 0o755);
  writeFileSync(file, 'ssh-rsa AAAA-old old\n');
  chmodSync(file, 0o644);
  const [result] = await run();
  expect(result?.status).toBe('completed');
  expect(readFileSync(file, 'utf8')).toBe(content);
  expect(statSync(ssh).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const saved = /backup in (\S+)/.exec(result?.detail ?? '')?.[1] ?? '';
  expect(readFileSync(saved.replace('~', join(file, '../..')), 'utf8')).toBe(
    'ssh-rsa AAAA-old old\n',
  );
});

/** Has a person add a key at the moment the formula hands its change over. */
function addDuringChange(executor: Executor, file: string, line: string) {
  const { guardedChange } = executor;
  executor.guardedChange = async (...args) => {
    appendFileSync(file, line);
    await guardedChange(...args);
  };
}

test('a key added during the change survives, and the step fails and says so', async () => {
  const { executor, file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(file, 'ssh-rsa AAAA-old old\n', { mode: 0o600 });
  addDuringChange(executor, file, 'ssh-ed25519 AAAA-phone phone\n');
  const [result] = await run();
  expect(result).toMatchObject({
    detail: expect.stringContaining('authorized_keys changed since the plan'),
    status: 'failed',
  });
  expect(readFileSync(file, 'utf8')).toBe('ssh-rsa AAAA-old old\nssh-ed25519 AAAA-phone phone\n');
});

test('a link or another type at ~/.ssh or the file is an unknown shape, left untouched', async () => {
  const linked = fixture();
  mkdirSync(join(linked.root, 'elsewhere'));
  symlinkSync(join(linked.root, 'elsewhere'), linked.ssh);
  const [onLink] = await linked.run();
  expect(onLink?.status).toBe('failed');
  expect(onLink?.detail).toContain('does not know this shape');
  expect(onLink?.detail).toContain('symlink');

  const fileAtFolder = fixture();
  writeFileSync(fileAtFolder.ssh, 'not a folder');
  expect((await fileAtFolder.run())[0]?.status).toBe('failed');

  const folderAtFile = fixture();
  mkdirSync(folderAtFile.file, { recursive: true });
  const [onFolder] = await folderAtFile.run();
  expect(onFolder?.status).toBe('failed');
  expect(onFolder?.detail).toContain('directory');

  const linkAtFile = fixture();
  mkdirSync(linkAtFile.ssh, { mode: 0o700 });
  writeFileSync(join(linkAtFile.root, 'keys'), content);
  symlinkSync(join(linkAtFile.root, 'keys'), linkAtFile.file);
  expect((await linkAtFile.run())[0]?.status).toBe('failed');
  expect(readFileSync(join(linkAtFile.root, 'keys'), 'utf8')).toBe(content);
});
