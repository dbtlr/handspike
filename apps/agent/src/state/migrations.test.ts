import { Database } from 'bun:sqlite';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { latestMigration, migrations } from './migrations.js';

const at = '2026-11-30T00:00:00.000Z';
const identity = '0b6f3c1e-1d2a-4c3b-9a8e-7f6d5c4b3a21';
const insertIdentity =
  'INSERT INTO log_identity (singleton, identity, created_at, origin, moved_aside, found, cause) VALUES (?, ?, ?, ?, ?, ?, ?)';
const digest = 'a'.repeat(64);
const insertEntry = `INSERT INTO log_entry (sequence, occurred_at, kind, payload, digest) VALUES (?, ?, ?, ?, '${digest}')`;

let database: Database;

beforeEach(() => {
  database = new Database(':memory:', { strict: true });
  for (const migration of migrations) {
    database.run(migration.sql);
  }
});

afterEach(() => {
  database.close();
});

const run = (sql: string, ...values: (string | number | null)[]): void => {
  database.query(sql).run(...values);
};

test('each migration is numbered by its position', () => {
  expect(migrations.map((migration) => migration.number)).toEqual(
    migrations.map((_migration, index) => index + 1),
  );
  expect(latestMigration).toBe(migrations.length);
});

test('the log takes one identity row, first-start with nothing else', () => {
  run(insertIdentity, 1, identity, at, 'first-start', null, null, null);
  expect(database.query('SELECT identity, origin FROM log_identity').all()).toEqual([
    { identity, origin: 'first-start' },
  ]);
});

test.each([
  ['moved-aside-newer', 'moved', 3, null],
  ['moved-aside-unreadable', 'moved', null, 'SQLITE_CORRUPT'],
  ['moved-aside-conflict', 'moved', null, null],
] as const)('the origin %s takes its own values', (origin, movedAside, found, cause) => {
  run(insertIdentity, 1, identity, at, origin, movedAside, found, cause);
  expect(database.query('SELECT origin FROM log_identity').get()).toEqual({ origin });
});

test.each([
  ['an upper-case identity', [1, identity.toUpperCase(), at, 'first-start', null, null, null]],
  ['an identity that is not a UUID', [1, 'not-a-uuid', at, 'first-start', null, null, null]],
  ['a NULL identity', [1, null, at, 'first-start', null, null, null]],
  ['a time not in toISOString form', [1, identity, '2026-11-30', 'first-start', null, null, null]],
  ['an unknown origin', [1, identity, at, 'restored', null, null, null]],
  ['first-start naming a folder', [1, identity, at, 'first-start', 'moved', null, null]],
  ['newer without found', [1, identity, at, 'moved-aside-newer', 'moved', null, null]],
  ['newer without a folder', [1, identity, at, 'moved-aside-newer', null, 3, null]],
  ['newer with a cause', [1, identity, at, 'moved-aside-newer', 'moved', 3, 'x']],
  ['unreadable without a cause', [1, identity, at, 'moved-aside-unreadable', 'moved', null, null]],
  ['unreadable with found', [1, identity, at, 'moved-aside-unreadable', 'moved', 3, 'x']],
  ['an empty folder name', [1, identity, at, 'moved-aside-unreadable', '', null, 'x']],
  ['conflict without a folder', [1, identity, at, 'moved-aside-conflict', null, null, null]],
  ['conflict with found', [1, identity, at, 'moved-aside-conflict', 'moved', 3, null]],
  ['conflict with a cause', [1, identity, at, 'moved-aside-conflict', 'moved', null, 'x']],
  ['found 0', [1, identity, at, 'moved-aside-newer', 'moved', 0, null]],
  ['a second singleton value', [2, identity, at, 'first-start', null, null, null]],
] as const)('the identity row refuses %s', (_name, values) => {
  expect(() => run(insertIdentity, ...values)).toThrow();
  expect(database.query('SELECT count(*) AS rows FROM log_identity').get()).toEqual({ rows: 0 });
});

test.each([
  ['a second row', insertIdentity],
  ['INSERT OR REPLACE', insertIdentity.replace('INSERT', 'INSERT OR REPLACE')],
  ['INSERT OR IGNORE', insertIdentity.replace('INSERT', 'INSERT OR IGNORE')],
])('once written, the identity refuses %s', (_name, sql) => {
  run(insertIdentity, 1, identity, at, 'first-start', null, null, null);
  const other = crypto.randomUUID();
  expect(() => run(sql, 1, other, at, 'first-start', null, null, null)).toThrow(
    'a log has one identity',
  );
  expect(database.query('SELECT identity FROM log_identity').all()).toEqual([{ identity }]);
});

test('the identity refuses an update and a delete', () => {
  run(insertIdentity, 1, identity, at, 'first-start', null, null, null);
  expect(() => run("UPDATE log_identity SET origin = 'first-start'")).toThrow(
    'a log identity never changes',
  );
  expect(() => run('DELETE FROM log_identity')).toThrow('a log identity never changes');
  expect(() => run(`UPDATE log_identity SET identity = '${crypto.randomUUID()}'`)).toThrow(
    'a log identity never changes',
  );
});

test('entries take the sequences from 1 in order', () => {
  run(insertEntry, 1, at, 'observed', '{}');
  run(insertEntry, 2, at, 'observed', '[]');
  expect(database.query('SELECT sequence FROM log_entry ORDER BY sequence').all()).toEqual([
    { sequence: 1 },
    { sequence: 2 },
  ]);
});

test.each([
  ['a first entry above 1', [2, at, 'observed', '{}']],
  ['a first entry at 0', [0, at, 'observed', '{}']],
  ['a negative first entry', [-1, at, 'observed', '{}']],
])('the log refuses %s', (_name, values) => {
  expect(() => run(insertEntry, ...values)).toThrow('the state-shift log is append-only');
});

test.each([
  ['a sequence that skips', insertEntry, [5, at, 'observed', '{}']],
  ['a held sequence', insertEntry, [1, at, 'observed', '{}']],
  [
    'INSERT OR REPLACE on a held sequence',
    insertEntry.replace('INSERT', 'INSERT OR REPLACE'),
    [1, at, 'observed', '[]'],
  ],
  [
    'INSERT OR IGNORE on a held sequence',
    insertEntry.replace('INSERT', 'INSERT OR IGNORE'),
    [1, at, 'observed', '[]'],
  ],
  [
    'REPLACE on a held sequence',
    insertEntry.replace('INSERT', 'REPLACE'),
    [2, at, 'observed', '[]'],
  ],
] as const)('after two entries the log refuses %s', (_name, sql, values) => {
  run(insertEntry, 1, at, 'observed', '{}');
  run(insertEntry, 2, at, 'observed', '{}');
  expect(() => run(sql, ...values)).toThrow('the state-shift log is append-only');
  expect(database.query('SELECT sequence, payload FROM log_entry ORDER BY sequence').all()).toEqual(
    [
      { payload: '{}', sequence: 1 },
      { payload: '{}', sequence: 2 },
    ],
  );
});

test('an entry with no sequence is refused, since SQLite hands none out', () => {
  expect(() =>
    run(
      'INSERT INTO log_entry (occurred_at, kind, payload, digest) VALUES (?, ?, ?, ?)',
      at,
      'observed',
      '{}',
      digest,
    ),
  ).toThrow();
});

test('the log has no sqlite_sequence to reset', () => {
  expect(() => run('DELETE FROM sqlite_sequence')).toThrow(/no such table/);
});

test.each([
  ['a NULL kind', [1, at, null, '{}']],
  ['an empty kind', [1, at, '', '{}']],
  ['a NULL payload', [1, at, 'observed', null]],
  ['a payload that is not JSON', [1, at, 'observed', '{']],
  ['a NULL time', [1, null, 'observed', '{}']],
  ['a time not in toISOString form', [1, '2026-11-30T00:00:00Z', 'observed', '{}']],
  ['an impossible date', [1, '2026-02-31T00:00:00.000Z', 'observed', '{}']],
  ['a sequence past the safe integers', [9_007_199_254_740_992, at, 'observed', '{}']],
])('an entry with %s is refused', (_name, values) => {
  expect(() => run(insertEntry, ...values)).toThrow();
});

test.each(['observed', 'run', 'operation'])('the log takes an entry of the kind %s', (kind) => {
  run(insertEntry, 1, at, kind, '{}');
  expect(database.query('SELECT kind FROM log_entry').all()).toEqual([{ kind }]);
});

test.each(['restored', 'Observed', 'observed ', 'k'])(
  'the log refuses an entry of the kind %j, which this version does not know',
  (kind) => {
    expect(() => run(insertEntry, 1, at, kind, '{}')).toThrow(
      'the state-shift log takes only the entry kinds its version knows',
    );
    expect(database.query('SELECT count(*) AS rows FROM log_entry').get()).toEqual({ rows: 0 });
  },
);

test('a run’s entries are found by the index on the run their payload names', () => {
  const plan = database
    .query<{ detail: string }, []>(
      "EXPLAIN QUERY PLAN SELECT sequence FROM log_entry WHERE kind IN ('run', 'operation') AND json_extract(payload, '$.run') = 'r' ORDER BY sequence",
    )
    .all();
  expect(plan.map((step) => step.detail).join('\n')).toContain('log_entry_by_run');
});

test('entries refuse an update and a delete', () => {
  run(insertEntry, 1, at, 'observed', '{}');
  expect(() => run("UPDATE log_entry SET kind = 'x'")).toThrow(
    'the state-shift log is append-only',
  );
  expect(() => run('UPDATE log_entry SET sequence = 7')).toThrow(
    'the state-shift log is append-only',
  );
  expect(() => run('DELETE FROM log_entry WHERE sequence = 1')).toThrow(
    'the state-shift log is append-only',
  );
});

const insertBare =
  'INSERT INTO log_entry (sequence, occurred_at, kind, payload) VALUES (?, ?, ?, ?)';

test.each([
  ['no digest', insertBare, [1, at, 'observed', '{}']],
  [
    'an upper-case digest',
    'INSERT INTO log_entry VALUES (?, ?, ?, ?, ?)',
    [1, at, 'observed', '{}', 'A'.repeat(64)],
  ],
  [
    'a short digest',
    'INSERT INTO log_entry VALUES (?, ?, ?, ?, ?)',
    [1, at, 'observed', '{}', 'ab'],
  ],
] as const)('an entry with %s is refused', (_name, sql, values) => {
  expect(() => run(sql, ...values)).toThrow();
  expect(database.query('SELECT count(*) AS rows FROM log_entry').get()).toEqual({ rows: 0 });
});

test('an entry with a digest cannot have it changed or cleared', () => {
  run(insertEntry, 1, at, 'observed', '{}');
  expect(() => run(`UPDATE log_entry SET digest = '${'b'.repeat(64)}'`)).toThrow(
    'the state-shift log is append-only',
  );
  expect(() => run('UPDATE log_entry SET digest = NULL')).toThrow(
    'the state-shift log is append-only',
  );
});

// A log at migration 1 with an identity and two entries, then migrated to the latest.
function logBeforeDigests(): Database {
  const old = new Database(':memory:', { strict: true });
  old.run(migrations[0]?.sql ?? '');
  old
    .query(insertIdentity)
    .run(1, identity, at, 'moved-aside-unreadable', 'moved', null, 'SQLITE_CORRUPT');
  for (const sequence of [1, 2]) {
    old.query(insertBare).run(sequence, at, 'observed', '{}');
  }
  for (const migration of migrations.slice(1)) {
    old.run(migration.sql);
  }
  return old;
}

test('migration 2 keeps the identity row and its guards', () => {
  const old = logBeforeDigests();
  try {
    expect(old.query('SELECT identity, origin, cause FROM log_identity').all()).toEqual([
      { cause: 'SQLITE_CORRUPT', identity, origin: 'moved-aside-unreadable' },
    ]);
    expect(() => old.run('DELETE FROM log_identity')).toThrow('a log identity never changes');
    expect(() => old.run("UPDATE log_identity SET origin = 'first-start'")).toThrow(
      'a log identity never changes',
    );
    expect(() =>
      old.query(insertIdentity).run(1, identity, at, 'first-start', null, null, null),
    ).toThrow('a log has one identity');
  } finally {
    old.close();
  }
});

test('entries written before migration 2 take their digests once each, in sequence order', () => {
  const old = logBeforeDigests();
  try {
    const fill = (sequence: number, value: string) =>
      old.query('UPDATE log_entry SET digest = ? WHERE sequence = ?').run(value, sequence);
    expect(() => fill(2, 'b'.repeat(64))).toThrow('the state-shift log is append-only');
    fill(1, 'a'.repeat(64));
    fill(2, 'b'.repeat(64));
    expect(() => fill(2, 'c'.repeat(64))).toThrow('the state-shift log is append-only');
    expect(() => old.run("UPDATE log_entry SET kind = 'x', digest = digest")).toThrow(
      'the state-shift log is append-only',
    );
    expect(old.query('SELECT sequence, digest FROM log_entry ORDER BY sequence').all()).toEqual([
      { digest: 'a'.repeat(64), sequence: 1 },
      { digest: 'b'.repeat(64), sequence: 2 },
    ]);
  } finally {
    old.close();
  }
});

test('recovery can look up each outcome by the integer start sequence', () => {
  const plan = database
    .query<{ detail: string }, []>(
      `EXPLAIN QUERY PLAN SELECT sequence FROM log_entry AS start
     WHERE kind = 'activity' AND NOT EXISTS (
       SELECT 1 FROM log_entry AS outcome WHERE outcome.kind = 'activity'
         AND CAST(json_extract(outcome.payload, '$.attempt') AS INTEGER) = start.sequence)`,
    )
    .all();
  expect(plan.some(({ detail }) => /SEARCH outcome .*activity_outcome/u.test(detail))).toBe(true);
});
