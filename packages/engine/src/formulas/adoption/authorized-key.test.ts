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
import { openRemoteExecutor } from '../../executor/remote/client.js';
import { memoryChannel } from '../../executor/remote/memory.js';
import { serveExecutor } from '../../executor/remote/server.js';
import { operation } from '../../formula/formula.js';
import { accessAuthorizedKey } from './authorized-key.js';
import { fileTools, rootedExecutor, runWith } from './fixtures.js';

const hubKey = 'ssh-ed25519 AAAAC3Nza-hub handspike-hub';
const personKey = 'ssh-rsa AAAA-person person@example.com';

function fixture() {
  const root = makeScratchDirectory('authorized-key');
  const executor = rootedExecutor(
    root,
    fileTools((path) => path),
  );
  const ssh = join(executor.home, '.ssh');
  const file = join(ssh, 'authorized_keys');
  const op = operation(accessAuthorizedKey, { key: hubKey });
  const run = () => runWith(executor, [op], join(root, 'backups'));
  return { executor, file, op, root, run, ssh };
}

test('access.authorized-key is SSH access, named for the file', () => {
  const { op } = fixture();
  expect(op.id).toBe('access.authorized-key:~/.ssh/authorized_keys');
  expect(accessAuthorizedKey.privilege).toBe('ssh-access');
  expect(() => operation(accessAuthorizedKey, { key: 'a\nb' })).toThrow();
  expect(() => operation(accessAuthorizedKey, { key: '' })).toThrow();
});

test('a missing folder and file are made, with modes 0700 and 0600, holding the key', async () => {
  const { file, run, ssh } = fixture();
  expect(await run()).toEqual([expect.objectContaining({ status: 'completed' })]);
  expect(statSync(ssh).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, 'utf8')).toBe(`${hubKey}\n`);
});

test("the account's own keys stay as they are: the key is added after them, with a backup first", async () => {
  const { file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  // No final line break, and a mode the formula did not choose, which it leaves.
  writeFileSync(file, personKey, { mode: 0o600 });
  chmodSync(file, 0o640);
  const [result] = await run();
  expect(result?.status).toBe('completed');
  expect(readFileSync(file, 'utf8')).toBe(`${personKey}\n${hubKey}\n`);
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(result?.detail).toMatch(/backup in /u);
});

test('the key is added to an existing file over the remote executor, as adoption does it', async () => {
  const { executor, file, op, root, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(file, `${personKey}\n`, { mode: 0o600 });
  const { channel, server } = memoryChannel();
  const served = serveExecutor({
    version: '1.0.0',
    executor: () => executor,
    input: server.input,
    send: server.send,
  });
  const session = await openRemoteExecutor(channel, '1.0.0');
  const [result] = await runWith(session.executor, [op], join(root, 'backups'));
  const closed = session.close();
  await served;
  server.end();
  await closed;
  expect(result).toMatchObject({
    detail: expect.stringContaining('backup in '),
    status: 'completed',
  });
  expect(readFileSync(file, 'utf8')).toBe(`${personKey}\n${hubKey}\n`);
});

test('a file that already holds the key, among others, holds, and nothing runs or changes', async () => {
  const { executor, file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o755 });
  writeFileSync(file, `${personKey}\n  ${hubKey}  \n`, { mode: 0o644 });
  const [result] = await run();
  expect(result).toMatchObject({ detail: 'already holds', status: 'completed' });
  expect(executor.calls).toEqual([]);
  expect(readFileSync(file, 'utf8')).toBe(`${personKey}\n  ${hubKey}  \n`);
});

/** Has a person add a key at the moment the formula hands its change over. */
function addDuringChange(executor: Executor, file: string, line: string) {
  const { guardedChange } = executor;
  executor.guardedChange = async (...args) => {
    appendFileSync(file, line);
    await guardedChange(...args);
  };
}

test('a key a person adds during the change survives, and the step fails and says so', async () => {
  const { executor, file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  writeFileSync(file, `${personKey}\n`, { mode: 0o600 });
  addDuringChange(executor, file, 'ssh-ed25519 AAAA-phone phone\n');
  const [result] = await run();
  expect(result).toMatchObject({
    detail: expect.stringContaining('authorized_keys changed since the plan'),
    status: 'failed',
  });
  expect(readFileSync(file, 'utf8')).toBe(`${personKey}\nssh-ed25519 AAAA-phone phone\n`);
});

test('every other byte stays, a byte order mark and carriage returns included', async () => {
  const { file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  const before = Buffer.from(`\ufeff# jos\u00e9\r\n${personKey}\r\n`);
  writeFileSync(file, before, { mode: 0o600 });
  expect((await run())[0]?.status).toBe('completed');
  expect(readFileSync(file)).toEqual(Buffer.concat([before, Buffer.from(`${hubKey}\n`)]));
});

test('a file that is not UTF-8 is an unknown shape, left untouched', async () => {
  const { file, run, ssh } = fixture();
  mkdirSync(ssh, { mode: 0o700 });
  const before = Buffer.from('ssh-ed25519 AAAA jos\u00e9\n', 'latin1');
  writeFileSync(file, before, { mode: 0o600 });
  const [result] = await run();
  expect(result).toMatchObject({
    detail: expect.stringContaining('not valid UTF-8'),
    status: 'failed',
  });
  expect(readFileSync(file)).toEqual(before);
});

test('a link or another type at ~/.ssh or the file is an unknown shape, left untouched', async () => {
  const linked = fixture();
  mkdirSync(join(linked.root, 'elsewhere'));
  symlinkSync(join(linked.root, 'elsewhere'), linked.ssh);
  const [onLink] = await linked.run();
  expect(onLink?.status).toBe('failed');
  expect(onLink?.detail).toContain('does not know this shape');

  const linkAtFile = fixture();
  mkdirSync(linkAtFile.ssh, { mode: 0o700 });
  writeFileSync(join(linkAtFile.root, 'other'), personKey);
  symlinkSync(join(linkAtFile.root, 'other'), linkAtFile.file);
  expect((await linkAtFile.run())[0]?.status).toBe('failed');
  expect(readFileSync(join(linkAtFile.root, 'other'), 'utf8')).toBe(personKey);
});
