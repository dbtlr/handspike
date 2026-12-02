import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import { servePassword } from './askpass.js';
import type { PasswordServer } from './askpass.js';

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
