import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { DatabaseNewerError, migrate, userVersion } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { claimServeFolder, HubAlreadyServingError } from '../local/listener.js';
import { latestMigration, migrations } from './migrations.js';
import { databaseReadiness, openDatabase, openToServe } from './open.js';

let directory = '';

// A file's permission bits.
function mode(file: string): number {
  return statSync(file).mode & 0o777;
}
const open: Database[] = [];

function opened(path: string): Database {
  const database = openDatabase(path);
  open.push(database);
  return database;
}

beforeEach(() => {
  directory = makeScratchDirectory('hub-open');
});

afterEach(() => {
  for (const database of open.splice(0)) {
    database.close();
  }
});

test('creates the parent folder and migrates a new database to the latest version', () => {
  const path = join(directory, 'state', 'handspike-hub', 'hub.db');
  const database = opened(path);
  expect(existsSync(path)).toBe(true);
  expect(userVersion(database)).toBe(latestMigration);
});

test('the database, its log files, its folder, and its backups are readable by their owner alone', () => {
  const folder = join(directory, 'handspike-hub');
  const path = join(folder, 'hub.db');
  const database = opened(path);
  database.run('INSERT INTO node (identity, paired_at) VALUES (?, ?)', [
    'node-a',
    '2026-11-30T23:55:34.434Z',
  ]);
  expect(mode(folder)).toBe(0o700);
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    expect(mode(file)).toBe(0o600);
  }

  // Start with an unversioned database so the first migration has data to back up.
  const previous = join(folder, 'previous.db');
  const original = new Database(previous, { create: true });
  try {
    original.run('CREATE TABLE kept (value TEXT)');
    original.run("INSERT INTO kept VALUES ('a')");
  } finally {
    original.close();
  }
  opened(previous);
  expect(mode(`${previous}.pre-1`)).toBe(0o600);
});

test('a database file another account could read becomes readable by its owner alone', () => {
  const path = join(directory, 'hub.db');
  writeFileSync(path, '');
  chmodSync(path, 0o644);
  opened(path);
  expect(mode(path)).toBe(0o600);
});

test("log files a crash left readable by another account become its owner's alone before use", () => {
  const path = join(directory, 'hub.db');
  opened(path).close();
  open.length = 0;
  for (const suffix of ['-wal', '-shm', '-journal']) {
    writeFileSync(`${path}${suffix}`, '');
    chmodSync(`${path}${suffix}`, 0o644);
  }
  opened(path);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (existsSync(`${path}${suffix}`)) {
      expect(mode(`${path}${suffix}`), suffix).toBe(0o600);
    }
  }
});

test('two Hubs that open one new database at the same moment both succeed', async () => {
  const module = join(import.meta.dirname, 'open.ts');
  const start = (path: string) =>
    Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { openDatabase } from ${JSON.stringify(module)}; openDatabase(${JSON.stringify(path)}).close();`,
      ],
      { stderr: 'pipe', stdout: 'ignore' },
    );
  const runs = Array.from({ length: 10 }, (_, index) => {
    const path = join(directory, `race-${index}.db`);
    return [start(path), start(path)];
  }).flat();
  const results = await Promise.all(
    runs.map(async (run) => ({
      code: await run.exited,
      stderr: await new Response(run.stderr).text(),
    })),
  );
  expect(results.filter((result) => result.code !== 0)).toEqual([]);
});

test('opens in write-ahead log mode with a busy timeout', () => {
  const database = opened(join(directory, 'hub.db'));
  expect(database.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(database.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
});

// Makes a database that an earlier Hub left one migration behind this one.
function olderDatabase(path: string): Database {
  const database = new Database(path, { create: true, strict: true });
  open.push(database);
  database.run('PRAGMA journal_mode = WAL');
  migrate(database, migrations.slice(0, -1));
  return database;
}

const backupsIn = (folder: string): string[] =>
  readdirSync(folder).filter((name) => name.includes('.pre-') || name.includes('.backup-'));

test('commits and checkpoints reach the drive, as those of the Agent do', () => {
  const database = opened(join(directory, 'hub.db'));
  // SQLite answers 2 for FULL.
  expect(database.query('PRAGMA synchronous').get()).toEqual({ synchronous: 2 });
  expect(database.query('PRAGMA fullfsync').get()).toEqual({ fullfsync: 1 });
  expect(database.query('PRAGMA checkpoint_fullfsync').get()).toEqual({ checkpoint_fullfsync: 1 });
});

test.each([
  ['a command', () => openDatabase(join(directory, 'hub.db'), { create: false })],
  [
    'a store command',
    () => openDatabase(join(directory, 'hub.db'), { create: false, store: 'unchecked' }),
  ],
  ['a second serve', () => openToServe(join(directory, 'hub.db'))],
])('%s of a newer Hub changes nothing in a database an older Hub serves', (_name, act) => {
  const path = join(directory, 'hub.db');
  const live = olderDatabase(path);
  const serving = claimServeFolder(path);
  onTestFinished(serving.release);
  writeFileSync(serving.socket, '');
  expect(act).toThrow(HubAlreadyServingError);
  expect(userVersion(live)).toBe(latestMigration - 1);
  expect(backupsIn(directory)).toEqual([]);
});

test('a command brings an older database to its version while no Hub serves, and frees the lock', () => {
  const path = join(directory, 'hub.db');
  olderDatabase(path);
  expect(userVersion(opened(path))).toBe(latestMigration);
  claimServeFolder(path).release();
});

test('a Hub that starts while a command changes the database waits for it and then serves', async () => {
  const path = join(directory, 'hub.db');
  olderDatabase(path);
  // Another process, since the wait blocks this one. It holds the lock with no socket, as a command does.
  const holder = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { claimServeFolder } from ${JSON.stringify(join(import.meta.dirname, '../local/listener.ts'))};
       const claimed = claimServeFolder(${JSON.stringify(path)});
       console.log('held');
       setTimeout(claimed.release, 500);`,
    ],
    { stdout: 'pipe' },
  );
  await holder.stdout.getReader().read();
  const { claimed, database } = openToServe(path);
  open.push(database);
  onTestFinished(claimed.release);
  expect(databaseReadiness(database)).toBeUndefined();
});

test('a command works beside a Hub that serves a database at its version', () => {
  const path = join(directory, 'hub.db');
  const { claimed, database } = openToServe(path);
  open.push(database);
  onTestFinished(claimed.release);
  expect(databaseReadiness(opened(path))).toBeUndefined();
});

test('a serve that cannot open its database frees the lock', () => {
  const path = join(directory, 'hub.db');
  opened(path).run(`PRAGMA user_version = ${latestMigration + 1}`);
  expect(() => openToServe(path)).toThrow(DatabaseNewerError);
  claimServeFolder(path).release();
});

test('a database newer than the Hub refuses, naming both versions and the backup this Hub reads', () => {
  const path = join(directory, 'hub.db');
  const database = opened(path);
  database.run(`PRAGMA user_version = ${latestMigration + 2}`);
  database.close();
  for (const number of [1, latestMigration + 1, latestMigration + 2, latestMigration + 3]) {
    writeFileSync(`${path}.pre-${number}`, '');
  }
  writeFileSync(`${path}.pre-x`, '');

  let error: unknown;
  try {
    openDatabase(path);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(DatabaseNewerError);
  const message = (error as Error).message;
  expect(message).toContain(String(latestMigration + 2));
  expect(message).toContain(String(latestMigration));
  expect(message.match(/\.pre-\w+/g)).toEqual([`.pre-${latestMigration + 1}`]);
});

test('a database newer than the Hub without the backup this Hub reads names none', () => {
  const path = join(directory, 'hub.db');
  const database = opened(path);
  database.run(`PRAGMA user_version = ${latestMigration + 1}`);
  database.close();
  writeFileSync(`${path}.pre-${latestMigration + 2}`, '');
  writeFileSync(`${path}.pre-${latestMigration + 3}`, '');
  expect(() => openDatabase(path)).toThrow(DatabaseNewerError);
  expect(() => openDatabase(path)).not.toThrow(/\.pre-/);
});

test('readiness is empty for a database at the latest migration', () => {
  expect(databaseReadiness(opened(join(directory, 'hub.db')))).toBeUndefined();
});

test('readiness names the cause when the database is behind or closed', () => {
  const database = new Database(join(directory, 'behind.db'), { create: true, strict: true });
  open.push(database);
  expect(databaseReadiness(database)).toMatch(/migration/);
  expect(databaseReadiness(database)).toMatch(/\.$/);

  const closed = opened(join(directory, 'closed.db'));
  closed.close();
  expect(databaseReadiness(closed)).toMatch(/\.$/);
});
