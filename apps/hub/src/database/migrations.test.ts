import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { migrate, userVersion } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { migrations } from './migrations.js';

let directory = '';
let database: Database;

beforeEach(() => {
  directory = makeScratchDirectory();
  database = new Database(join(directory, 'hub.db'), { create: true, strict: true });
});

afterEach(() => {
  database.close();
  rmSync(directory, { recursive: true });
});

test('each migration number equals its position', () => {
  expect(migrations.map((migration) => migration.number)).toEqual(
    migrations.map((_, index) => index + 1),
  );
});

test('a fresh database migrates to the latest version', () => {
  expect(migrate(database, migrations)).toEqual([1, 2]);
  expect(userVersion(database)).toBe(migrations.length);
  const tables = database
    .query("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all();
  expect(tables).toEqual([
    { name: 'credential' },
    { name: 'hub_credential' },
    { name: 'node' },
    { name: 'node_state' },
    { name: 'state_shift' },
  ]);
});
