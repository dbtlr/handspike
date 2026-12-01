import { Database } from 'bun:sqlite';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { latestMigration, userVersion } from './migrations.js';
import { DatabaseNewerError, databaseReadiness, openDatabase } from './open.js';
import { makeScratchDirectory } from './scratch-directory.js';

let directory = '';
const open: Database[] = [];

function opened(path: string): Database {
  const database = openDatabase(path);
  open.push(database);
  return database;
}

beforeEach(() => {
  directory = makeScratchDirectory();
});

afterEach(() => {
  for (const database of open.splice(0)) {
    database.close();
  }
  rmSync(directory, { recursive: true });
});

test('creates the parent folder and migrates a new database to the latest version', () => {
  const path = join(directory, 'state', 'handspike-hub', 'hub.db');
  const database = opened(path);
  expect(existsSync(path)).toBe(true);
  expect(userVersion(database)).toBe(latestMigration);
});

test('opens in write-ahead log mode with a busy timeout', () => {
  const database = opened(join(directory, 'hub.db'));
  expect(database.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  expect(database.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
});

test('a database newer than the Hub refuses, naming both versions and the newest backup', () => {
  const path = join(directory, 'hub.db');
  const database = opened(path);
  database.run(`PRAGMA user_version = ${latestMigration + 2}`);
  database.close();
  writeFileSync(`${path}.pre-1`, '');
  writeFileSync(`${path}.pre-3`, '');
  writeFileSync(`${path}.pre-12`, '');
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
  expect(message).toContain(`${path}.pre-12`);
  expect(message).not.toContain(`${path}.pre-3`);
});

test('a database newer than the Hub with no backup says so without naming one', () => {
  const path = join(directory, 'hub.db');
  const database = opened(path);
  database.run(`PRAGMA user_version = ${latestMigration + 1}`);
  database.close();
  expect(() => openDatabase(path)).toThrow(DatabaseNewerError);
  expect(() => openDatabase(path)).not.toThrow(/\.pre-/);
});

test('readiness is empty for a database at the latest migration', () => {
  expect(databaseReadiness(opened(join(directory, 'hub.db')))).toBeUndefined();
});

test('readiness names the cause when the database is behind, closed, or missing', () => {
  const database = new Database(join(directory, 'behind.db'), { create: true, strict: true });
  open.push(database);
  expect(databaseReadiness(database)).toMatch(/migration/);
  expect(databaseReadiness(database)).toMatch(/\.$/);

  const closed = opened(join(directory, 'closed.db'));
  closed.close();
  expect(databaseReadiness(closed)).toMatch(/\.$/);

  expect(databaseReadiness(undefined)).toMatch(/no database/);
});
