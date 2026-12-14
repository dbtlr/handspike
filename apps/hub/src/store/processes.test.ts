import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { readKeyFile, storeKeyPath } from './key-file.js';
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

test('a reader that finds the key file ahead of the database waits for the rotation to commit', async () => {
  const before = readKeyFile(storeKeyPath(path))?.id;
  const rotation = other('rotate-slowly', 'rotation');
  await expect.poll(() => existsSync(rotation.marker), { timeout: 10000 }).toBe(true);
  // The key file already holds the new key, and the database still records the old one.
  expect(readKeyFile(storeKeyPath(path))?.id).not.toBe(before);
  const database = openDatabase(path);
  try {
    expect(hubStore(database).get('tls-anchor')).toBe('a value both processes must still read');
  } finally {
    database.close();
  }
  expect(await rotation.exited).toBe(0);
}, 20000);
