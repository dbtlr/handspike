import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { VersionMismatchError } from '@handspike/engine/executor/remote/client.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { beforeEach, expect, test } from 'vite-plus/test';

import { sshConnection } from './connect.js';
import type { SshConnection } from './connection.js';
import { shellQuote } from './quote.js';
import { writeStandIns } from './stand-ins.js';
import type { StandIns } from './stand-ins.js';
import { openSshTransport } from './transport.js';

// The connection over the stand-in `ssh` and `sudo` (stand-ins.ts), whose sessions run on this
// machine. The Hub's build is the Agent's own `executor` command, started from its source, so
// these tests prove the Hub's side and the Agent's side of the protocol fit together.

const offered = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOfferedKeyOfTheStandInMachine0000000000';
const password = 'a password';
const agentMain = resolve(import.meta.dirname, '../../../agent/src/main.ts');
const agentVersion = '0.0.0';

let scratch = '';
let standIns: StandIns;
let home = '';

beforeEach(() => {
  scratch = makeScratchDirectory('ssh-connect');
  standIns = writeStandIns(
    join(scratch, 'stand-ins'),
    { offeredKeys: [offered], password },
    process.execPath,
  );
  home = join(scratch, 'home');
  mkdirSync(home);
});

/** Opens a connection whose build runs the Agent's `executor` command with `home` as its home. */
async function open(
  options: { version?: string; signal?: AbortSignal } = {},
): Promise<SshConnection> {
  const build = join(scratch, 'build');
  writeFileSync(
    build,
    `#!/bin/sh\nHOME=${shellQuote(home)} exec ${shellQuote(process.execPath)} ${shellQuote(agentMain)} "$@"\n`,
  );
  const handle = processHandle();
  const env = { PATH: `${standIns.bin}:/usr/bin:/bin:/usr/sbin:/sbin` };
  const { uid, gid } = userInfo();
  const transport = await openSshTransport(
    {
      cwd: scratch,
      env,
      spawn: (command, args, spawnOptions) =>
        handle.spawn(command, args, {
          ...spawnOptions,
          cwd: spawnOptions?.cwd ?? scratch,
          env: spawnOptions?.env ?? env,
        }),
    },
    { hostKeys: [offered], identity: 'node-a.example.com', port: 22 },
    { account: 'user', password },
    {
      build: () => build,
      folder: join(scratch, 'connection'),
      knownHostsFile: join(scratch, 'known_hosts'),
      version: options.version ?? agentVersion,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    {
      folder: () => join(scratch, 'far', 'libexec', 'handspike'),
      mode: 0o755,
      name: 'handspike-agent',
      owner: { gid, uid },
    },
  );
  return sshConnection(transport, options.version ?? agentVersion);
}

test("an executor is the far command's, with the home it names, as root and as the login account", async () => {
  const connection = await open();
  try {
    await Promise.all(
      (['login', 'root'] as const).map(async (as) => {
        const executor = await connection.executor(as);
        expect(executor.home).toBe(home);
        await executor.writeFile(`${home}/${as}.txt`, as, 0o644);
        expect(readFileSync(join(home, `${as}.txt`), 'utf8')).toBe(as);
        expect((await executor.run('/bin/echo', ['ran']))?.stdout).toBe('ran\n');
      }),
    );
    expect(standIns.records().filter((record) => record.program === 'sudo').length).toBeGreaterThan(
      0,
    );
  } finally {
    await connection.close();
  }
});

test('a command that serves another version is refused before any call', async () => {
  const connection = await open({ version: '9.9.9' });
  try {
    await expect(connection.executor('login')).rejects.toBeInstanceOf(VersionMismatchError);
  } finally {
    await connection.close();
  }
});

test("closing the connection ends a run's program, and the run resolves with its exit code", async () => {
  const connection = await open();
  const executor = await connection.executor('login');
  const running = executor.run('/bin/sleep', ['30']);
  await sleep(100);
  const started = Date.now();
  await connection.close();
  expect((await running)?.code).toBeGreaterThan(0);
  expect(Date.now() - started).toBeLessThan(10_000);
  await expect(executor.stat(home)).rejects.toThrow(/ended/u);
});

test("cancelling the connection's signal ends a run's program as closing does", async () => {
  const cancel = new AbortController();
  const connection = await open({ signal: cancel.signal });
  const executor = await connection.executor('root');
  const running = executor.run('/bin/sleep', ['30']);
  await sleep(100);
  cancel.abort();
  expect((await running)?.code).toBeGreaterThan(0);
  await connection.close();
  await expect(connection.executor('login')).rejects.toThrow(/closed/u);
});
