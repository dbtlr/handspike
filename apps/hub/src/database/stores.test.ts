import { Database } from 'bun:sqlite';

import { migrate } from '@handspike/service/migrations.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { migrations } from './migrations.js';

// What the Hub's schema refuses at the SQL level, past every store's own checks. What the stores
// read back is proven through the report recorder, in `./reports.test.ts`.

let database: Database;

beforeEach(() => {
  database = new Database(':memory:', { strict: true });
  database.run('PRAGMA foreign_keys = ON');
  migrate(database, migrations);
});

afterEach(() => {
  database.close();
});

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 10, 30, 12) + offsetMs).toISOString();
const digest = (character: string): string => character.repeat(64);

const insertLog = (log: string, heard: number) =>
  database.run(
    `INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
     VALUES ('node-a', ?, ?, '{"kind":"first-start"}', ?, ?)`,
    [log, t(0), t(0), heard],
  );

const insertEntry = (sequence: number, arrival: number, entryDigest: string | null, or = '') =>
  database.run(
    `INSERT ${or} INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival, digest)
     VALUES ('node-a', 'log-1', ?, ?, ?, 'observed', '{}', ?, ?)`,
    [sequence, t(0), t(0), arrival, entryDigest],
  );

const insertState = (state: string, log = 'log-1') =>
  database.run(
    "INSERT INTO node_state (node, log, sequence, state) VALUES ('node-a', ?, NULL, ?)",
    [log, state],
  );

const insertGap = (log: string, or = '') =>
  database.run(
    `INSERT ${or} INTO gap (node, heard_at, previous_log, previous_sequence, log, created_at, origin)
     VALUES ('node-a', ?, 'log-1', NULL, ?, ?, '{"kind":"first-start"}')`,
    [t(0), log, t(0)],
  );

test('the state-shift log refuses REPLACE, UPDATE, and DELETE', () => {
  insertEntry(1, 1, digest('a'));
  expect(() => insertEntry(1, 5, digest('b'), 'OR REPLACE')).toThrow('append-only');
  expect(() => insertEntry(2, 1, digest('b'), 'OR REPLACE')).toThrow('append-only');
  expect(() => database.run("UPDATE state_shift SET kind = 'x'")).toThrow('append-only');
  expect(() => database.run('DELETE FROM state_shift')).toThrow('append-only');
  expect(database.query('SELECT sequence, digest FROM state_shift').all()).toEqual([
    { digest: digest('a'), sequence: 1 },
  ]);
});

test('a state-shift entry carries a digest of 64 lower-case hex characters', () => {
  expect(() => insertEntry(1, 1, null)).toThrow('digest');
  for (const bad of [digest('A'), digest('g'), 'ab']) {
    expect(() => insertEntry(1, 1, bad), bad).toThrow('CHECK');
  }
  insertEntry(1, 1, digest('0'));
});

test('the time columns refuse any text but the toISOString form', () => {
  for (const bad of [
    'garbage',
    '2026-02-31T12:00:00.000Z',
    '2000-01-01T24:00:00.000Z',
    '2026-11-30T12:00:00Z',
  ]) {
    expect(
      () =>
        database.run(
          `INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
           VALUES ('node-a', 'log-1', NULL, NULL, ?, 1)`,
          [bad],
        ),
      bad,
    ).toThrow('CHECK');
  }
  insertLog('log-1', 1);
});

test('Node state must be a JSON object and reflect a log the Hub holds', () => {
  insertLog('log-1', 1);
  for (const bad of ['[1]', '"a"', '1', 'null', 'not json']) {
    expect(() => insertState(bad), bad).toThrow('CHECK');
  }
  expect(() => insertState('{}', 'log-unheard')).toThrow('FOREIGN KEY');
  insertState('{}');
});

test('the gaps refuse REPLACE, UPDATE, and DELETE', () => {
  insertLog('log-1', 1);
  insertLog('log-2', 2);
  insertGap('log-2');
  expect(() => insertGap('log-2', 'OR REPLACE')).toThrow('append-only');
  expect(() => database.run("UPDATE gap SET heard_at = '2027-01-01T00:00:00.000Z'")).toThrow(
    'append-only',
  );
  expect(() => database.run('DELETE FROM gap')).toThrow('append-only');
  expect(database.query('SELECT log FROM gap').all()).toEqual([{ log: 'log-2' }]);
});

test('a gap names logs the Hub holds', () => {
  insertLog('log-1', 1);
  expect(() => insertGap('log-unheard')).toThrow('FOREIGN KEY');
});
