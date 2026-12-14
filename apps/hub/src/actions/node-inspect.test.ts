import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { writeStandIns } from '../ssh/stand-ins.js';

const offered = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOfferedKeyOfTheStandInMachine0000000000';
const password = 'bootstrap-password';
const machine = {
  address: 'node-a.example.com',
  bootstrap: { account: 'user' },
  host_keys: [offered],
  needs_facts: ['writable:~/bin'],
};
const output = [
  'inventory',
  'Linux',
  '6.1',
  'x86_64',
  'CPU',
  '4',
  '8000000',
  'user',
  'user staff',
  'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk 1024 64 960 7% /',
  'git',
  'no',
  'xcode-tools',
  'no',
  'homebrew',
  'no',
  'writable:~/bin',
  'yes',
  'end',
  '',
].join('\0');

async function inspect(
  declaration: unknown,
  reply = { code: 0, stdout: output },
  stdin = `${password}\n`,
) {
  const cwd = makeScratchDirectory('inspect-');
  const ssh = writeStandIns(cwd, { offeredKeys: [offered], password, reply }, process.execPath);
  await writeFile(join(cwd, 'machine.json'), JSON.stringify(declaration));
  const mock = mockProcess({
    argv: ['node', 'inspect', '--declaration', 'machine.json', '--database', 'state/hub.db'],
    cwd,
    env: { PATH: `${ssh.bin}:/usr/bin:/bin` },
    stdin,
  });
  // Only mkfifo is real. The stand-in ssh uses its own askpass pipe in the scratch folder.
  const code = await hub.run({
    process: { ...mock, spawn: (...args) => processHandle().spawn(...args) },
  });
  const records = ssh.records();
  expect(JSON.stringify([mock.stdout.text, mock.stderr.text, records])).not.toContain(password);
  return { code, cwd, records, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

test('node inspect pins the key and runs only inspection as the bootstrap login without opening a database', async () => {
  const result = await inspect(machine);
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    account: 'user',
    facts: { 'writable:~/bin': { status: 'yes' } },
    platform: 'Linux',
  });
  expect(await readdir(join(result.cwd, 'state'))).toEqual(['ssh']);
  expect(await readFile(join(result.cwd, 'state/ssh/known_hosts'), 'utf8')).toContain(offered);
  expect(await readdir(join(result.cwd, 'state/ssh/c'))).toEqual([]);
  const sessions = result.records.filter(
    ({ program, argv }) => program === 'ssh' && !argv.includes('-N') && !argv.includes('-O'),
  );
  expect(sessions).toHaveLength(1);
  expect(sessions[0]?.argv.at(-1)).toMatch(/^'\/bin\/sh'.*'writable:~\/bin'/su);
});

test('node inspect refuses a check containing the bootstrap password before starting SSH', async () => {
  const result = await inspect({ ...machine, needs_facts: [`program:${password}`] });
  expect(result.code).not.toBe(0);
  expect(result.records).toEqual([]);
});

test('node inspect refuses a declaration that holds the bootstrap password, naming the field, before starting SSH', async () => {
  const result = await inspect({ ...machine, bootstrap: { account: 'user', password } });
  expect(result.code).not.toBe(0);
  expect(result.records).toEqual([]);
  expect(result.stderr).toContain('bootstrap.password');
  expect(result.stderr).toContain('standard input');
});

test('node inspect needs the bootstrap password on standard input, and refuses one too short', async () => {
  const missing = await inspect(machine, undefined, '');
  expect(missing.code).not.toBe(0);
  expect(missing.records).toEqual([]);
  const short = await inspect(machine, undefined, 'short\n');
  expect(short.code).not.toBe(0);
  expect(short.records).toEqual([]);
  expect(short.stderr).toContain('at least 8 characters');
  expect(short.stderr).not.toContain('short\n');
});

test('node inspect refuses a changed host key before login and leaves no pin', async () => {
  const result = await inspect({ ...machine, host_keys: [offered.replace('Offered', 'Another')] });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain('host key');
  expect(result.records.map(({ program }) => program)).toEqual(['ssh']);
  expect(await readdir(join(result.cwd, 'state/ssh'))).not.toContain('known_hosts');
});

test('a failed inspection keeps no raw output and closes the connection', async () => {
  const result = await inspect(machine, { code: 1, stdout: 'private diagnostic' });
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('inspection program failed');
  expect(result.stderr).not.toContain('private diagnostic');
  expect(await readdir(join(result.cwd, 'state/ssh/c'))).toEqual([]);
});

test('node inspect refuses an oversized reply without rendering a partial result', async () => {
  const result = await inspect(machine, { code: 0, stdout: 'x'.repeat(16 * 1024 * 1024 + 1) });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain('exceeded its output limit');
  expect(result.stdout).toBe('');
});

test('a malformed check names the field and accepted check forms without quoting its value', async () => {
  const result = await inspect({ ...machine, needs_facts: ['private text'] });
  expect(result.code).not.toBe(0);
  expect(result.records).toEqual([]);
  expect(result.stderr).toContain('needs_facts.0');
  expect(result.stderr).toContain('program:NAME');
  expect(result.stderr).not.toContain('private text');
});
