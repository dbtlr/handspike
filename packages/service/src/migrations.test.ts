import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import {
  assertInstant,
  DatabaseNewerError,
  migrate,
  optionalInstant,
  publishBackup,
  userVersion,
} from './migrations.js';
import type { Migration } from './migrations.js';

let directory = '';
let path = '';
const open: Database[] = [];

function connect(): Database {
  const database = new Database(path, { create: true, strict: true });
  open.push(database);
  return database;
}

// Files of the database itself, without SQLite's write-ahead log and shared-memory companions.
function files(): string[] {
  return readdirSync(directory)
    .filter((name) => !name.endsWith('-wal') && !name.endsWith('-shm'))
    .toSorted();
}

const twoMigrations: readonly Migration[] = [
  { name: 'first', number: 1, sql: 'CREATE TABLE one (x INTEGER);' },
  { name: 'second', number: 2, sql: 'CREATE TABLE two (x INTEGER);' },
];

beforeEach(() => {
  directory = makeScratchDirectory('service-migrations');
  path = join(directory, 'state.db');
});

afterEach(() => {
  for (const database of open.splice(0)) {
    database.close();
  }
});

test('a fresh database migrates to the latest version', () => {
  const database = connect();
  expect(migrate(database, twoMigrations)).toEqual([1, 2]);
  expect(userVersion(database)).toBe(2);
  const tables = database
    .query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  expect(tables).toEqual([{ name: 'one' }, { name: 'two' }]);
});

test('a second run applies nothing and writes no backup', () => {
  const database = connect();
  migrate(database, twoMigrations);
  const before = files();
  expect(migrate(database, twoMigrations)).toEqual([]);
  expect(files()).toEqual(before);
});

test('a database below the latest is backed up under the first migration it lacks', () => {
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER); INSERT INTO precious VALUES (7);');
  migrate(database, twoMigrations);

  expect(files()).toEqual(['state.db', 'state.db.pre-1']);
  const backup = new Database(join(directory, 'state.db.pre-1'), { readonly: true });
  open.push(backup);
  expect(backup.query('SELECT x FROM precious').get()).toEqual({ x: 7 });
  expect(userVersion(backup)).toBe(0);
});

test('a fresh empty database holds nothing to back up', () => {
  const database = connect();
  migrate(database, twoMigrations);
  expect(files()).toEqual(['state.db']);
});

test('with one migration applied, the backup is named for the second', () => {
  const database = connect();
  migrate(database, twoMigrations.slice(0, 1));
  expect(files()).toEqual(['state.db']);

  expect(migrate(database, twoMigrations)).toEqual([2]);
  expect(files()).toEqual(['state.db', 'state.db.pre-2']);
  const backup = new Database(join(directory, 'state.db.pre-2'), { readonly: true });
  open.push(backup);
  expect(userVersion(backup)).toBe(1);
  expect(backup.query("SELECT name FROM sqlite_schema WHERE name = 'two'").get()).toBeNull();
});

test('a backup replaces an older file of the same name', () => {
  writeFileSync(join(directory, 'state.db.pre-1'), 'an older backup');
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER);');
  migrate(database, twoMigrations);

  const backup = new Database(join(directory, 'state.db.pre-1'), { readonly: true });
  open.push(backup);
  expect(backup.query("SELECT name FROM sqlite_schema WHERE name = 'precious'").get()).toEqual({
    name: 'precious',
  });
});

test('a copy that lacks no migration, because another process migrated meanwhile, is deleted', () => {
  const database = connect();
  migrate(database, twoMigrations);
  database.run('VACUUM INTO ?', [join(directory, 'state.db.partial-1')]);
  publishBackup(path, join(directory, 'state.db.partial-1'), twoMigrations);
  expect(files()).toEqual(['state.db']);
});

test('a copy is named for what it holds, not for what was read before it was made', () => {
  const database = connect();
  migrate(database, twoMigrations.slice(0, 1));
  database.run('VACUUM INTO ?', [join(directory, 'state.db.partial-1')]);
  publishBackup(path, join(directory, 'state.db.partial-1'), twoMigrations);
  expect(files()).toEqual(['state.db', 'state.db.pre-2']);
});

test('no partial file is left behind', () => {
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER);');
  migrate(database, twoMigrations);
  expect(files().every((name) => name === 'state.db' || /^state\.db\.pre-\d+$/.test(name))).toBe(
    true,
  );
});

test('the copy is written inside a folder beside the database that only its owner can enter', () => {
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER);');
  const folders: { folder: string; mode: number }[] = [];
  const run = database.run.bind(database);
  // Records the folder of the copy while `VACUUM INTO` writes it.
  database.run = ((sql: string, ...rest: unknown[]) => {
    if (sql.startsWith('VACUUM INTO')) {
      const folder = dirname((rest[0] as string[])[0] as string);
      folders.push({ folder, mode: statSync(folder).mode & 0o777 });
    }
    return (run as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof database.run;

  migrate(database, twoMigrations);
  expect(folders).toHaveLength(1);
  expect(dirname(folders[0]?.folder ?? '')).toBe(directory);
  expect(folders[0]?.mode).toBe(0o700);
  expect(files()).toEqual(['state.db', 'state.db.pre-1']);
});

test('a database newer than the list refuses', () => {
  const database = connect();
  database.run('PRAGMA user_version = 3');
  expect(() => migrate(database, twoMigrations)).toThrow(DatabaseNewerError);
  expect(userVersion(database)).toBe(3);
});

test('a database another process made newer before the transaction refuses', () => {
  const database = connect();
  const other = connect();
  const run = database.run.bind(database);
  // Another Hub migrates past this one's list between the first read and the transaction.
  database.run = ((sql: string, ...rest: unknown[]) => {
    if (sql === 'BEGIN IMMEDIATE') {
      other.run('PRAGMA user_version = 3');
    }
    return (run as (...args: unknown[]) => unknown)(sql, ...rest);
  }) as typeof database.run;

  expect(() => migrate(database, twoMigrations)).toThrow(DatabaseNewerError);
  expect(userVersion(other)).toBe(3);
});

test('a second process that starts after the first migrated applies nothing', () => {
  const first = connect();
  const second = connect();
  migrate(first, twoMigrations);
  expect(migrate(second, twoMigrations)).toEqual([]);
  expect(userVersion(second)).toBe(2);
});

test('a row another connection commits after the backup is in the backup', () => {
  const database = connect();
  database.run('PRAGMA journal_mode = WAL');
  migrate(database, twoMigrations.slice(0, 1));
  const other = connect();
  const begin = database.run.bind(database);
  let committed = false;
  // The other connection commits once the copy is made, just before the runner takes the write lock.
  vi.spyOn(database, 'run').mockImplementation((sql, ...rest) => {
    if (sql === 'BEGIN IMMEDIATE' && !committed) {
      committed = true;
      other.run('INSERT INTO one VALUES (7)');
    }
    return begin(sql, ...rest);
  });
  expect(migrate(database, twoMigrations)).toEqual([2]);
  expect(files()).toEqual(['state.db', 'state.db.pre-2']);
  const backup = new Database(`${path}.pre-2`, { strict: true });
  open.push(backup);
  expect(userVersion(backup)).toBe(1);
  expect(backup.query('SELECT x FROM one').all()).toEqual([{ x: 7 }]);
});

test('a failing migration changes nothing', () => {
  const database = connect();
  const broken: Migration[] = [
    twoMigrations[0] as Migration,
    { name: 'broken', number: 2, sql: 'CREATE TABLE two (x INTEGER); SELECT * FROM missing;' },
  ];
  expect(() => migrate(database, broken)).toThrow();
  expect(userVersion(database)).toBe(0);
  expect(database.query("SELECT name FROM sqlite_schema WHERE type = 'table'").all()).toEqual([]);
  expect(existsSync(path)).toBe(true);
});

test('assertInstant takes the toISOString form and refuses any other, an impossible date included', () => {
  expect(() => assertInstant('at', '2026-11-30T23:55:34.434Z')).not.toThrow();
  for (const value of [
    '2026-02-31T00:00:00.000Z',
    '2026-11-30T23:55:34Z',
    '2026-11-30T23:55:34.434+00:00',
    '2026-11-30',
    'yesterday',
  ]) {
    expect(() => assertInstant('at', value), value).toThrow(RangeError);
  }
  expect(() => assertInstant('observedAt', 'x')).toThrow(/^observedAt must be an ISO 8601 instant/);
});

test('an optional instant column holds null or an instant, and refuses any other text', () => {
  const database = new Database(':memory:', { strict: true });
  try {
    database.run(`CREATE TABLE t (${optionalInstant('at')}) STRICT`);
    database.run('INSERT INTO t VALUES (NULL)');
    database.run("INSERT INTO t VALUES ('2026-11-30T12:00:00.000Z')");
    for (const bad of ['garbage', '2026-02-31T12:00:00.000Z', '2026-11-30T12:00:00Z', '']) {
      expect(() => database.run('INSERT INTO t VALUES (?)', [bad]), bad).toThrow('CHECK');
    }
  } finally {
    database.close();
  }
});
