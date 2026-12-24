import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { storeKeyPath } from './key-file.js';
import type { readKeyFile } from './key-file.js';
import { rotateKey } from './keys.js';
import { atRaisePoint, raisePointNames } from './raise-points.fixture.js';
import type { RaisePoint } from './raise-points.fixture.js';
import { needRaise, readState, recordRaising } from './state.js';
import { hubStore } from './store.js';
import { readTrustFile, trustFilePath } from './trust-file.js';

// Two Hub processes on one database: a command beside a running Hub. Every change to the store's
// files holds the database's write lock, and a process that finds the files and the database
// different waits for that lock before it believes what it found.

// What another process does just before each of the next reads of a key file, in order.
const steps = vi.hoisted(() => [] as (() => void)[]);
vi.mock('./key-file.js', async (importOriginal) => {
  const file = await importOriginal<{ readonly readKeyFile: typeof readKeyFile }>();
  const stepped: typeof readKeyFile = (...args) => {
    steps.shift()?.();
    return file.readKeyFile(...args);
  };
  return { ...file, readKeyFile: stepped };
});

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
  // Before the scratch folder goes, so a failed test never removes files a process still uses.
  onTestFinished(async () => {
    await child.exited;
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
  // The database is now one ahead of the trust file.
  expect(count()).toBe(0);
  const database = openDatabase(path);
  database.close();
  expect(await pairing.exited).toBe(0);
  expect(count()).toBe(2);
}, 20000);

/** Runs a second Hub process that records a change and is killed at `point`. */
function dieAt(point: RaisePoint): void {
  const { signalCode } = Bun.spawnSync([process.execPath, fixture, path, 'die', point]);
  expect(signalCode).toBe('SIGKILL');
}

test.each(raisePointNames)(
  'a Hub killed %s opens again without a hold, its trust file level with its database',
  (point) => {
    dieAt(point);
    const database = openDatabase(path);
    expect(count()).toBe(readState(database)?.count);
    expect(hubStore(database).get('tls-anchor')).toBe(
      point === 'between the record and its file write'
        ? 'replaced'
        : 'a value both processes must still read',
    );
    database.close();
  },
  20000,
);

test.each(
  raisePointNames.flatMap((here) =>
    (
      ['between the raise and its file write', 'between the record and its file write'] as const
    ).map((there) => [here, there] as const),
  ),
)(
  'a change that is %s when another Hub is killed %s is recorded, and an earlier copy is held',
  (here, there) => {
    const database = openDatabase(path);
    const copy = join(folder, 'copy.db');
    atRaisePoint(database, here, () => {
      database.run('VACUUM INTO ?', [copy]);
      dieAt(there);
    });
    recordRaising(database, () => {
      needRaise(database);
      hubStore(database).put('hub-credential/node-a', 'recorded');
    });
    expect(count()).toBe(readState(database)?.count);
    database.close();
    const again = openDatabase(path);
    expect(hubStore(again).get('hub-credential/node-a')).toBe('recorded');
    again.close();
    const copied = new Database(copy, { readonly: true });
    expect(readState(copied)?.count).toBeLessThan(count()!);
    copied.close();
  },
  20000,
);

test('two processes that change trust at once leave the database and the trust file agreeing', async () => {
  const first = other('pair-often', 'first');
  const second = other('pair-often', 'second');
  expect(await first.exited).toBe(0);
  expect(await second.exited).toBe(0);
  expect(count()).toBe(10);
  const database = openDatabase(path);
  database.close();
}, 20000);

/** Opens the database as a running Hub and as a command beside it, and forgets the steps after. */
function hubAndCommand() {
  const running = openDatabase(path);
  const command = openDatabase(path);
  onTestFinished(() => {
    steps.length = 0;
    command.close();
    running.close();
  });
  return { command, running };
}

test('a key file renamed while a Hub looks for the key hides no entry, also in a transaction', () => {
  const { command, running } = hubAndCommand();
  const key = storeKeyPath(path);
  const old = readFileSync(key);
  rotateKey(command);
  // The files as a rotation leaves them once it has committed and before it renames the new key.
  renameSync(key, `${key}.next`);
  writeFileSync(key, old);
  steps.push(
    () => {},
    () => renameSync(`${key}.next`, key),
  );
  const read = running.transaction(() => hubStore(running).get('tls-anchor'));
  expect(read.deferred()).toBe('a value both processes must still read');
});

test('a whole rotation between the read of an entry and of its key hides no entry', () => {
  const { command, running } = hubAndCommand();
  rotateKey(command);
  steps.push(() => rotateKey(command));
  expect(hubStore(running).get('tls-anchor')).toBe('a value both processes must still read');
});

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
