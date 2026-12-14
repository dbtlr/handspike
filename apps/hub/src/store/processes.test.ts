import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { storeKeyPath } from './key-file.js';
import { hubStore } from './store.js';
import { readTrustFile, trustFilePath } from './trust-file.js';

// Two Hub processes on one database: a command beside a running Hub. Every change to the store's
// files holds the database's write lock, and a process that finds the files and the database
// different waits for that lock before it believes what it found.

const fixture = join(import.meta.dirname, 'other-process.fixture.ts');
let folder = '';
let path = '';

beforeEach(() => {
  folder = makeScratchDirectory('hub-store-processes');
  path = join(folder, 'hub.db');
  const database = openDatabase(path);
  hubStore(database).put('tls-anchor', 'a value both processes must still read');
  database.close();
});

function other(action: string, name: string) {
  const marker = join(folder, name);
  const child = Bun.spawn([process.execPath, fixture, path, action, marker], {
    stderr: 'inherit',
    stdout: 'inherit',
  });
  return { exited: child.exited, marker };
}

const count = (): number | undefined => {
  const file = readTrustFile(trustFilePath(path));
  return file.kind === 'read' ? file.count : undefined;
};

test('a pairing another process is part way through is never taken for a restore', async () => {
  const pairing = other('pair-slowly', 'pairing');
  await expect.poll(() => existsSync(pairing.marker), { timeout: 10000 }).toBe(true);
  // The trust file is now one ahead of what the database has committed.
  expect(count()).toBe(1);
  const database = openDatabase(path);
  database.close();
  expect(await pairing.exited).toBe(0);
  expect(count()).toBe(1);
}, 20000);

test('two processes that change trust at once leave the database and the trust file agreeing', async () => {
  const first = other('pair-often', 'first');
  const second = other('pair-often', 'second');
  expect(await first.exited).toBe(0);
  expect(await second.exited).toBe(0);
  expect(count()).toBe(10);
  const database = openDatabase(path);
  database.close();
}, 20000);

test('a Hub keeps reading its entries while another process rotates the key again and again', async () => {
  const running = openDatabase(path);
  try {
    const rotation = other('rotate-often', 'rotation');
    await expect.poll(() => existsSync(rotation.marker), { timeout: 10000 }).toBe(true);
    const state = { done: false };
    const finished = (async () => {
      const code = await rotation.exited;
      state.done = true;
      return code;
    })();
    let reads = 0;
    while (!state.done) {
      // A command beside the running Hub: a new open, which settles what a rotation left.
      const command = openDatabase(path);
      expect(hubStore(command).get('tls-anchor')).toBe('a value both processes must still read');
      command.close();
      // The running Hub itself, which holds whichever key it last read.
      expect(hubStore(running).get('tls-anchor')).toBe('a value both processes must still read');
      reads += 1;
      // oxlint-disable-next-line no-await-in-loop -- yield so the other process's exit is seen.
      await Bun.sleep(1);
    }
    expect(await finished).toBe(0);
    expect(reads).toBeGreaterThan(0);
  } finally {
    running.close();
  }
  expect(existsSync(`${storeKeyPath(path)}.next`)).toBe(false);
}, 30000);
