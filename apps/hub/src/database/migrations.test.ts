import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import {
  DatabaseNewerError,
  migrate,
  migrations,
  publishBackup,
  userVersion,
} from './migrations.js';
import type { Migration } from './migrations.js';
import { makeScratchDirectory } from './scratch-directory.js';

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
  directory = makeScratchDirectory();
  path = join(directory, 'hub.db');
});

afterEach(() => {
  for (const database of open.splice(0)) {
    database.close();
  }
  rmSync(directory, { recursive: true });
});

test('each migration number equals its position', () => {
  expect(migrations.map((migration) => migration.number)).toEqual(
    migrations.map((_, index) => index + 1),
  );
});

test('a fresh database migrates to the latest version', () => {
  const database = connect();
  expect(migrate(database)).toEqual([1]);
  expect(userVersion(database)).toBe(migrations.length);
  const tables = database
    .query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  expect(tables).toEqual([{ name: 'node_state' }, { name: 'state_shift' }]);
});

test('a second run applies nothing and writes no backup', () => {
  const database = connect();
  migrate(database);
  const before = files();
  expect(migrate(database)).toEqual([]);
  expect(files()).toEqual(before);
});

test('a database below the latest is backed up under the first migration it lacks', () => {
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER); INSERT INTO precious VALUES (7);');
  migrate(database);

  expect(files()).toEqual(['hub.db', 'hub.db.pre-1']);
  const backup = new Database(join(directory, 'hub.db.pre-1'), { readonly: true });
  open.push(backup);
  expect(backup.query('SELECT x FROM precious').get()).toEqual({ x: 7 });
  expect(userVersion(backup)).toBe(0);
});

test('a fresh empty database holds nothing to back up', () => {
  const database = connect();
  migrate(database, twoMigrations);
  expect(files()).toEqual(['hub.db']);
});

test('with one migration applied, the backup is named for the second', () => {
  const database = connect();
  migrate(database, twoMigrations.slice(0, 1));
  expect(files()).toEqual(['hub.db']);

  expect(migrate(database, twoMigrations)).toEqual([2]);
  expect(files()).toEqual(['hub.db', 'hub.db.pre-2']);
  const backup = new Database(join(directory, 'hub.db.pre-2'), { readonly: true });
  open.push(backup);
  expect(userVersion(backup)).toBe(1);
  expect(backup.query("SELECT name FROM sqlite_schema WHERE name = 'two'").get()).toBeNull();
});

test('a backup replaces an older file of the same name', () => {
  writeFileSync(join(directory, 'hub.db.pre-1'), 'an older backup');
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER);');
  migrate(database);

  const backup = new Database(join(directory, 'hub.db.pre-1'), { readonly: true });
  open.push(backup);
  expect(backup.query("SELECT name FROM sqlite_schema WHERE name = 'precious'").get()).toEqual({
    name: 'precious',
  });
});

test('a copy that lacks no migration, because another Hub migrated meanwhile, is deleted', () => {
  const database = connect();
  migrate(database, twoMigrations);
  database.run('VACUUM INTO ?', [join(directory, 'hub.db.partial-1')]);
  publishBackup(path, join(directory, 'hub.db.partial-1'), twoMigrations);
  expect(files()).toEqual(['hub.db']);
});

test('a copy is named for what it holds, not for what was read before it was made', () => {
  const database = connect();
  migrate(database, twoMigrations.slice(0, 1));
  database.run('VACUUM INTO ?', [join(directory, 'hub.db.partial-1')]);
  publishBackup(path, join(directory, 'hub.db.partial-1'), twoMigrations);
  expect(files()).toEqual(['hub.db', 'hub.db.pre-2']);
});

test('no partial file is left behind', () => {
  const database = connect();
  database.run('CREATE TABLE precious (x INTEGER);');
  migrate(database);
  expect(files().every((name) => name === 'hub.db' || /^hub\.db\.pre-\d+$/.test(name))).toBe(true);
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

  migrate(database);
  expect(folders).toHaveLength(1);
  expect(dirname(folders[0]?.folder ?? '')).toBe(directory);
  expect(folders[0]?.mode).toBe(0o700);
  expect(files()).toEqual(['hub.db', 'hub.db.pre-1']);
});

test('a database newer than the list refuses', () => {
  const database = connect();
  database.run('PRAGMA user_version = 3');
  expect(() => migrate(database, twoMigrations)).toThrow(DatabaseNewerError);
  expect(userVersion(database)).toBe(3);
});

test('a database another Hub made newer before the transaction refuses', () => {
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

test('a second Hub that starts after the first migrated applies nothing', () => {
  const first = connect();
  const second = connect();
  migrate(first, twoMigrations);
  expect(migrate(second, twoMigrations)).toEqual([]);
  expect(userVersion(second)).toBe(2);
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
