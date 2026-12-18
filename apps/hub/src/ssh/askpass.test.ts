import { constants, mkdirSync, writeFileSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
// Waits without `Bun.sleep`, which a test below holds.
import { setTimeout as wait } from 'node:timers/promises';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import { servePassword } from './askpass.js';
import type { PasswordServer } from './askpass.js';
import { passwordPipe } from './options.js';

const password = 'pa$$ \'w"ord` $(id)';

/** What `servePassword` runs `mkfifo` through: this machine. */
function here(folder: string): Pick<Host, 'spawn'> {
  const handle = processHandle();
  return {
    spawn: (command, args, options) =>
      handle.spawn(command, args, { ...options, cwd: folder, env: { PATH: '/usr/bin:/bin' } }),
  };
}

/** What the askpass program prints, as `ssh` runs it. */
async function ask(server: PasswordServer): Promise<string> {
  const child = Bun.spawn([server.askpass, 'password: '], { stderr: 'ignore', stdout: 'pipe' });
  const [answer] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return answer;
}

test('serves the password to each askpass run until it stops', async () => {
  const folder = makeScratchDirectory('askpass');
  const server = await servePassword(here(folder), folder, password);
  try {
    expect(await ask(server)).toBe(`${password}\n`);
    expect(await ask(server)).toBe(`${password}\n`);
  } finally {
    await server.stop();
  }
});

test('an askpass run that reaches the pipe after the server last looked ends without the password', async () => {
  const folder = makeScratchDirectory('askpass');
  const sleep = Bun.sleep;
  const looked = Promise.withResolvers<undefined>();
  // Holds the server between two looks for a reader, as when a login is cancelled while the
  // askpass program it started is still on its way to the pipe.
  Bun.sleep = async (ms) => {
    await looked.promise;
    return sleep(ms);
  };
  let child: Bun.Subprocess<'ignore', 'pipe', 'ignore'> | undefined;
  try {
    const server = await servePassword(here(folder), folder, password);
    child = Bun.spawn([server.askpass, 'password: '], { stderr: 'ignore', stdout: 'pipe' });
    await wait(300);
    const stopped = server.stop();
    looked.resolve(undefined);
    await stopped;
    const ended = await Promise.race([
      Promise.all([new Response(child.stdout).text(), child.exited]),
      wait(3000).then(() => 'still running'),
    ]);
    // It ends without the password and fails, whether it read end-of-file (exit 1) or, starting
    // later, found no pipe (dash exits 2 there, bash 1).
    expect(ended).not.toBe('still running');
    const [printed, code] = ended as [string, number];
    expect(printed).toBe('');
    expect(code).not.toBe(0);
  } finally {
    Bun.sleep = sleep;
    looked.resolve(undefined);
    child?.kill('SIGKILL');
  }
});

/** The pipe opened to write once an askpass program has it open to read. */
async function openOnceRead(pipe: string): Promise<FileHandle> {
  for (;;) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- looks again until the reader is there.
      return await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENXIO')) {
        throw error;
      }
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- looks again until the reader is there.
    await wait(10);
  }
}

test('an askpass run that opens the pipe while a writer with nothing for it closes still gets the password', async () => {
  const folder = makeScratchDirectory('askpass');
  const sleep = Bun.sleep;
  const held = Promise.withResolvers<undefined>();
  const looked = Promise.withResolvers<undefined>();
  // Holds the server between two looks for a reader, from its first look on, so the writer below
  // is the only one the askpass run meets before the server looks again.
  Bun.sleep = async (ms) => {
    held.resolve(undefined);
    await looked.promise;
    return sleep(ms);
  };
  let child: Bun.Subprocess<'ignore', 'pipe', 'ignore'> | undefined;
  let server: PasswordServer | undefined;
  try {
    server = await servePassword(here(folder), folder, password);
    await held.promise;
    child = Bun.spawn([server.askpass, 'password: '], { stderr: 'ignore', stdout: 'pipe' });
    // A writer that ends without writing to this run, as the server's writer does when the run
    // reaches the pipe just after the server served the run before it, before that writer closed.
    const finished = await openOnceRead(join(folder, passwordPipe));
    await finished.close();
    looked.resolve(undefined);
    const answered = await Promise.race([
      Promise.all([new Response(child.stdout).text(), child.exited]),
      wait(3000).then(() => 'still running'),
    ]);
    expect(answered).toEqual([`${password}\n`, 0]);
  } finally {
    Bun.sleep = sleep;
    looked.resolve(undefined);
    child?.kill('SIGKILL');
    await server?.stop();
  }
});

test('more password logins at once than the file thread pool holds leave file calls free', async () => {
  const scratch = makeScratchDirectory('askpass');
  const count = availableParallelism() + 4;
  const servers: PasswordServer[] = [];
  try {
    for (let index = 0; index < count; index++) {
      const folder = join(scratch, `connection-${index}`);
      mkdirSync(folder);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each server starts before the next.
      servers.push(await servePassword(here(folder), folder, password));
    }
    const probe = join(scratch, 'probe');
    writeFileSync(probe, 'free');
    const read = await Promise.race([
      readFile(probe, 'utf8'),
      Bun.sleep(3000).then(() => 'blocked'),
    ]);
    expect(read).toBe('free');
    expect(await Promise.all(servers.map(ask))).toEqual(servers.map(() => `${password}\n`));
  } finally {
    await Promise.all(servers.map((server) => server.stop()));
  }
});
