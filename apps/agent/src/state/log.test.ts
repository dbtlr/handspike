import { constants as sqlite, Database, SQLiteError } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';

import { entryDigest, verifyChain } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import { settleRunsAtStart } from '../runs/at-start.js';
import type { AgentStatePaths } from './folder.js';
import { prepareStateFolder } from './folder.js';
import { isCorruption, moveAsideForConflict, openLocalLog } from './log.js';
import type { LocalLog, LogEntry } from './log.js';
import { latestMigration, migrations } from './migrations.js';

const uid = process.getuid?.() ?? 0;
// Root opens a file at mode 000 anyway, so the tests that make a file unreadable by mode skip there.
const modeBlocks = uid !== 0;
const platform = process.platform;
const now = '2026-11-30T23:55:34.434Z';
const movedName = '2026-11-30T23-55-34.434Z';
const at = '2026-11-30T00:00:00.000Z';
const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

let scratch = '';
let paths: AgentStatePaths;
const opened: LocalLog[] = [];

beforeEach(() => {
  scratch = makeScratchDirectory('agent-log');
  paths = prepareStateFolder(join(scratch, 'state'), uid, platform, () => {});
});

afterEach(() => {
  for (const log of opened.splice(0)) {
    log.close();
  }
});

const open = (instant = now): LocalLog => {
  const log = openLocalLog({ now: instant, paths, platform });
  opened.push(log);
  return log;
};

const closeAll = (): void => {
  for (const log of opened.splice(0)) {
    log.close();
  }
};

const entry = (label: string, payload: Record<string, number> = {}) => ({
  kind: 'observed' as const,
  occurredAt: at,
  payload: { label, ...payload },
});

const labels = (entries: readonly LogEntry[]): unknown[] =>
  entries.map((read) => (read.payload as { label?: unknown }).label);

const movedFolders = (): string[] => readdirSync(paths.movedAside).toSorted();

// A raw connection to a database file the test sets up, with no persistent write-ahead log.
function connect(path: string, create = false): Database {
  const database = new Database(path, { create, readwrite: true, strict: true });
  database.fileControl(sqlite.SQLITE_FCNTL_PERSIST_WAL, 0);
  return database;
}

// Writes a log as this version builds it, with `count` padded entries, outside `openLocalLog`.
function writeLog(folder: string, count: number, identity = crypto.randomUUID()): string {
  mkdirSync(folder, { recursive: true });
  const database = connect(join(folder, 'agent.db'), true);
  database.run('BEGIN');
  database.run(migrations[0]?.sql ?? '');
  database.run('PRAGMA user_version = 1');
  database
    .query(
      "INSERT INTO log_identity (singleton, identity, created_at, origin) VALUES (1, ?, ?, 'first-start')",
    )
    .run(identity, at);
  for (let sequence = 1; sequence <= count; sequence += 1) {
    database
      .query('INSERT INTO log_entry VALUES (?, ?, ?, ?)')
      .run(sequence, at, 'observed', JSON.stringify({ pad: 'x'.repeat(200) }));
  }
  database.run('COMMIT');
  database.close();
  chmodSync(join(folder, 'agent.db'), 0o600);
  return identity;
}

// Overwrites most of page `page` (from 1) of the database at `path`, past its header.
function damagePage(path: string, page: number): void {
  const pageSize = readFileSync(path).readUInt16BE(16);
  const fd = openSync(path, 'r+');
  try {
    writeSync(fd, Buffer.alloc(pageSize - 16, 165), 0, pageSize - 16, (page - 1) * pageSize + 8);
  } finally {
    closeSync(fd);
  }
}

const pageCount = (path: string): number =>
  readFileSync(path).length / readFileSync(path).readUInt16BE(16);

test('a first start builds a new log with a random identity and origin first-start', () => {
  const log = open();
  expect(log.identity.identity).toMatch(lowercaseUuid);
  expect(log.identity.createdAt).toBe(now);
  expect(log.identity.origin).toEqual({ kind: 'first-start' });
  expect(log.readiness()).toBeUndefined();
  expect(existsSync(paths.nextLogFolder)).toBe(false);
  expect(statSync(paths.log).mode & 0o777).toBe(0o600);
  expect(statSync(paths.logFolder).mode & 0o777).toBe(0o700);
  expect(movedFolders()).toEqual([]);
});

test('two first starts give two identities', () => {
  const first = open().identity.identity;
  closeAll();
  rmSync(paths.logFolder, { recursive: true });
  expect(open().identity.identity).not.toBe(first);
});

test('entries take the sequences from 1 and read back in order, after any sequence', () => {
  const log = open();
  expect(log.append(entry('first', { a: 1 }))).toMatchObject({
    ...entry('first', { a: 1 }),
    sequence: 1,
  });
  log.append(entry('second'));
  log.append(entry('third'));
  expect(log.readSince(0, 10).map((read) => read.sequence)).toEqual([1, 2, 3]);
  expect(labels(log.readSince(0, 10))).toEqual(['first', 'second', 'third']);
  expect(log.readSince(0, 10)[0]?.payload).toEqual({ a: 1, label: 'first' });
  expect(log.readSince(1, 1).map((read) => read.sequence)).toEqual([2]);
  expect(log.readSince(3, 10)).toEqual([]);
});

test('readSince refuses a limit or sequence that is not a whole number in range', () => {
  const log = open();
  expect(() => log.readSince(0, 0)).toThrow(RangeError);
  expect(() => log.readSince(0, -1)).toThrow(RangeError);
  expect(() => log.readSince(-1, 1)).toThrow(RangeError);
  expect(() => log.readSince(0.5, 1)).toThrow(RangeError);
});

test('a restart reads the same identity and every entry back', () => {
  const log = open();
  const { identity } = log.identity;
  log.append(entry('kept'));
  closeAll();
  const again = open('2026-12-01T00:00:00.000Z');
  expect(again.identity.identity).toBe(identity);
  expect(again.identity.createdAt).toBe(now);
  expect(labels(again.readSince(0, 10))).toEqual(['kept']);
  expect(again.append(entry('next')).sequence).toBe(2);
  expect(movedFolders()).toEqual([]);
});

test('closing the log leaves no write-ahead log files behind', () => {
  open().append(entry('k'));
  closeAll();
  expect(readdirSync(paths.logFolder)).toEqual(['agent.db']);
});

test('an append with a time not in toISOString form throws RangeError and writes nothing', () => {
  const log = open();
  for (const occurredAt of ['2026-11-30T00:00:00Z', '2026-11-30', 'yesterday']) {
    expect(() => log.append({ ...entry('k'), occurredAt })).toThrow(RangeError);
  }
  expect(log.readSince(0, 10)).toEqual([]);
});

test('an append with a payload JSON cannot carry exactly throws TypeError and writes nothing', () => {
  const log = open();
  expect(() => log.append({ ...entry('k'), payload: { a: Number.NaN } })).toThrow(TypeError);
  expect(log.readSince(0, 10)).toEqual([]);
});

test('a closed log is not ready', () => {
  const log = open();
  log.close();
  opened.splice(0);
  expect(log.readiness()).toMatch(/closed/);
});

test('a log a later version migrated is checkpointed and moved aside whole, and a new log names it', () => {
  // A later version's log with entries still in its write-ahead log, as a crash leaves it.
  writeCrashedLog((writer) => {
    writer.run('CREATE TABLE later (x)');
    writer.run('INSERT INTO later VALUES (42)');
    writer.run('PRAGMA user_version = 99');
  });

  const log = open();
  expect(log.identity.origin).toEqual({
    found: 99,
    kind: 'moved-aside-newer',
    movedAside: movedName,
  });
  expect(movedFolders()).toEqual([movedName]);
  const moved = join(paths.movedAside, movedName);
  expect(readdirSync(moved)).toEqual(['agent.db']);
  const old = connect(join(moved, 'agent.db'));
  try {
    expect(old.query('SELECT x FROM later').get()).toEqual({ x: 42 });
  } finally {
    old.close();
  }
  expect(log.readSince(0, 10)).toEqual([]);
});

test('a log that is not a database is moved aside, its folder whole, as SQLITE_NOTADB', () => {
  mkdirSync(paths.logFolder);
  writeFileSync(paths.log, 'not a database '.repeat(100));
  writeFileSync(join(paths.logFolder, 'agent.db.pre-1'), 'a backup the migration runner left');
  const log = open();
  expect(log.identity.origin).toEqual({
    cause: 'SQLITE_NOTADB',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
  expect(readdirSync(join(paths.movedAside, movedName)).toSorted()).toEqual([
    'agent.db',
    'agent.db.pre-1',
  ]);
  expect(readFileSync(join(paths.movedAside, movedName, 'agent.db'), 'utf8')).toBe(
    'not a database '.repeat(100),
  );
});

test.each([
  ['an empty agent.db', () => writeFileSync(paths.log, '')],
  ['no agent.db', () => {}],
  [
    'user_version 1 and no log_identity table',
    () => {
      const database = connect(paths.log, true);
      database.run('CREATE TABLE other (x)');
      database.run('PRAGMA user_version = 1');
      database.close();
    },
  ],
  [
    'a log_identity table with no row',
    () => {
      const database = connect(paths.log, true);
      database.run(migrations[0]?.sql ?? '');
      database.run('PRAGMA user_version = 1');
      database.close();
    },
  ],
])('a log with %s is moved aside as no-log-identity', (_name, make) => {
  mkdirSync(paths.logFolder);
  make();
  const log = open();
  expect(log.identity.origin).toEqual({
    cause: 'no-log-identity',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
});

test('a log whose entry pages are damaged fails quick_check and is moved aside as SQLITE_CORRUPT', () => {
  writeLog(paths.logFolder, 200);
  damagePage(paths.log, pageCount(paths.log));
  expect(open().identity.origin).toEqual({
    cause: 'SQLITE_CORRUPT',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
});

test.skipIf(!modeBlocks)('a log the Agent may not open throws and moves nothing', () => {
  const identity = writeLog(paths.logFolder, 1);
  chmodSync(paths.log, 0o000);
  try {
    expect(() => open()).toThrow();
    expect(movedFolders()).toEqual([]);
  } finally {
    chmodSync(paths.log, 0o600);
  }
  expect(open().identity.identity).toBe(identity);
});

// Puts into `log/` a log whose last entries sit in its write-ahead log, as a crash leaves it, and
// lets `change` change the source log before the files are copied.
function writeCrashedLog(change: (writer: Database) => void): void {
  const source = join(scratch, 'source');
  writeLog(source, 1);
  const writer = new Database(join(source, 'agent.db'), { readwrite: true, strict: true });
  try {
    writer.run('PRAGMA journal_mode = WAL');
    writer.run('PRAGMA wal_autocheckpoint = 0');
    change(writer);
    mkdirSync(paths.logFolder);
    for (const name of ['agent.db', 'agent.db-wal']) {
      copyFileSync(join(source, name), join(paths.logFolder, name));
    }
  } finally {
    writer.close();
  }
}

test('a write-ahead log a crash left is closed to mode 0600 before the log opens', () => {
  writeCrashedLog((writer) => {
    writer
      .query('INSERT INTO log_entry VALUES (2, ?, ?, ?)')
      .run(at, 'observed', '{"label":"from-the-wal"}');
  });
  chmodSync(`${paths.log}-wal`, 0o644);
  const log = open();
  expect(statSync(`${paths.log}-wal`).mode & 0o777).toBe(0o600);
  expect(labels(log.readSince(1, 10))).toEqual(['from-the-wal']);
});

test('a log with a corrupt marker is moved aside with the marker code', () => {
  writeLog(paths.logFolder, 1);
  writeFileSync(join(paths.logFolder, 'corrupt'), 'SQLITE_NOTADB\n');
  expect(open().identity.origin).toEqual({
    cause: 'SQLITE_NOTADB',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
  expect(readdirSync(join(paths.movedAside, movedName))).toContain('corrupt');
});

test('corruption found by readSince marks the log, which is not ready and moves aside at the next start', () => {
  writeLog(paths.logFolder, 200);
  // The first open gives the entries their digests; closing it checkpoints them into the database.
  open();
  closeAll();
  const log = open();
  // Another connection's commit makes the log's connection drop its cached pages.
  const other = new Database(paths.log, { readwrite: true, strict: true });
  other.run('CREATE TABLE poke (x)');
  other.close();
  damagePage(paths.log, 4);
  expect(() => log.readSince(0, 1000)).toThrow(SQLiteError);
  expect(log.readiness()).toMatch(/SQLITE_CORRUPT/);
  expect(readFileSync(join(paths.logFolder, 'corrupt'), 'utf8')).toBe('SQLITE_CORRUPT');
  closeAll();
  expect(open().identity.origin).toEqual({
    cause: 'SQLITE_CORRUPT',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
});

test('a moved-aside name already taken gets the next number', () => {
  mkdirSync(join(paths.movedAside, movedName));
  writeFileSync(join(paths.movedAside, movedName, 'agent.db'), 'an earlier move');
  mkdirSync(join(paths.movedAside, `${movedName}-2`));
  writeFileSync(join(paths.movedAside, `${movedName}-2`, 'agent.db'), 'another');
  mkdirSync(paths.logFolder);
  writeFileSync(paths.log, '');
  expect(open().identity.origin).toMatchObject({ movedAside: `${movedName}-3` });
});

// Bun gives only primary codes, so an extended one is stated on an error Bun's SQLiteError
// accepts as its own, which it does by name.
const sqliteError = (errno: number): unknown =>
  Object.assign(new Error('test'), { errno, name: 'SQLiteError' });
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
};

test('isCorruption accepts SQLite corruption by its primary code, an extended one included', () => {
  const garbage = join(scratch, 'garbage.db');
  writeFileSync(garbage, 'not a database '.repeat(100));
  const database = new Database(garbage, { readwrite: true });
  try {
    expect(isCorruption(thrown(() => database.query('PRAGMA user_version').get()))).toBe(true);
  } finally {
    database.close();
  }
  const memory = new Database(':memory:');
  try {
    expect(isCorruption(thrown(() => memory.run('SELECT * FROM missing')))).toBe(false);
  } finally {
    memory.close();
  }
  expect(isCorruption(sqliteError(11))).toBe(true);
  // SQLITE_CORRUPT_INDEX, 11 | (3 << 8), and SQLITE_NOTADB.
  expect(isCorruption(sqliteError(779))).toBe(true);
  expect(isCorruption(sqliteError(26))).toBe(true);
  expect(isCorruption(sqliteError(5))).toBe(false);
  expect(isCorruption(Object.assign(new Error('EAGAIN'), { errno: 11 }))).toBe(false);
  expect(isCorruption('SQLITE_CORRUPT')).toBe(false);
});

// The crash points of moving a log aside. Each test sets up what a crash at that point leaves.

// Moves a later version's log aside once, and gives the new log's identity.
function moveNewerAside(): string {
  writeLog(paths.logFolder, 1);
  const database = connect(paths.log);
  database.run('PRAGMA user_version = 99');
  database.close();
  const identity = open().identity.identity;
  closeAll();
  return identity;
}

test('a crash after naming the destination leaves an empty folder, which is kept and not reused', () => {
  writeLog(paths.logFolder, 1);
  const database = connect(paths.log);
  database.run('PRAGMA user_version = 99');
  database.close();
  mkdirSync(join(paths.movedAside, movedName));
  open();
  expect(movedFolders()).toEqual([movedName, `${movedName}-2`]);
  expect(readdirSync(join(paths.movedAside, movedName))).toEqual([]);
  expect(readdirSync(join(paths.movedAside, `${movedName}-2`))).toEqual(['agent.db']);
});

test('a crash after building log.next, before the old log moved, keeps the old log and starts the move again', () => {
  const abandoned = moveNewerAside();
  // Put the state back as it was just before step 3: the old log in place, the new one in log.next.
  renameSync(paths.logFolder, paths.nextLogFolder);
  renameSync(join(paths.movedAside, movedName), paths.logFolder);
  mkdirSync(join(paths.movedAside, movedName));

  const log = open();
  expect(log.identity.identity).not.toBe(abandoned);
  expect(log.identity.origin).toEqual({
    found: 99,
    kind: 'moved-aside-newer',
    movedAside: `${movedName}-2`,
  });
  // The empty folder the crash left is kept, so its name is not reused.
  expect(movedFolders()).toEqual([movedName, `${movedName}-2`]);
  expect(existsSync(paths.nextLogFolder)).toBe(false);
});

test('a crash after the old log moved finishes the swap with the log already built', () => {
  const built = moveNewerAside();
  renameSync(paths.logFolder, paths.nextLogFolder);

  const log = open('2026-12-01T00:00:00.000Z');
  expect(log.identity.identity).toBe(built);
  expect(log.identity.origin).toEqual({
    found: 99,
    kind: 'moved-aside-newer',
    movedAside: movedName,
  });
  expect(movedFolders()).toEqual([movedName]);
  expect(existsSync(paths.nextLogFolder)).toBe(false);
});

test.skipIf(!modeBlocks)(
  'a built log.next that cannot be read for now is kept, and the swap finishes once it can be',
  () => {
    const built = moveNewerAside();
    renameSync(paths.logFolder, paths.nextLogFolder);
    const database = join(paths.nextLogFolder, 'agent.db');
    chmodSync(database, 0o000);
    expect(() => open('2026-12-01T00:00:00.000Z')).toThrow();
    expect(existsSync(database)).toBe(true);

    chmodSync(database, 0o600);
    expect(open('2026-12-01T00:00:00.000Z').identity.identity).toBe(built);
  },
);

test('a log.next with no identity and no log beside it was never finished, and is removed', () => {
  mkdirSync(paths.nextLogFolder);
  writeFileSync(join(paths.nextLogFolder, 'agent.db'), '');
  const log = open();
  expect(log.identity.origin).toEqual({ kind: 'first-start' });
  expect(existsSync(paths.nextLogFolder)).toBe(false);
});

test('a crash after the swap, before the log opened, leaves a log that opens as it is', () => {
  const built = moveNewerAside();
  expect(open().identity.identity).toBe(built);
  expect(movedFolders()).toEqual([movedName]);
});

test('the credential store and the update record are never moved', () => {
  writeFileSync(paths.credentials, '{}');
  writeFileSync(paths.update, '{}');
  mkdirSync(paths.logFolder);
  writeFileSync(paths.log, 'not a database '.repeat(100));
  open();
  expect(existsSync(paths.credentials)).toBe(true);
  expect(existsSync(paths.update)).toBe(true);
  expect(readdirSync(join(paths.movedAside, movedName))).toEqual(['agent.db']);
});

// The settings that make an append survive a power loss, as `connect` and `useLogSettings` set
// them.
const durableSettings = [
  'PRAGMA synchronous = FULL',
  'PRAGMA fullfsync = ON',
  'PRAGMA checkpoint_fullfsync = ON',
  'PRAGMA journal_mode = WAL',
];

// Opens the log while recording each `run` call by connection, and gives the settings each
// connection that wrote the log set, in order.
function settingsByConnection(): string[][] {
  const run = vi.spyOn(Database.prototype, 'run');
  try {
    open();
    const byConnection = new Map<unknown, string[]>();
    run.mock.calls.forEach(([sql], index) => {
      const connection = run.mock.contexts[index];
      if (typeof sql === 'string' && durableSettings.includes(sql)) {
        byConnection.set(connection, [...(byConnection.get(connection) ?? []), sql]);
      }
    });
    return [...byConnection.values()];
  } finally {
    run.mockRestore();
  }
}

test('the connection that builds a new log and the one that opens it both make every write durable', () => {
  expect(settingsByConnection()).toEqual([durableSettings, durableSettings]);
});

test('the connection that reopens a log makes every write durable', () => {
  open();
  closeAll();
  expect(settingsByConnection()).toEqual([durableSettings]);
});

// Opens the log while recording, by connection, each `run` call and each close, and gives every
// connection's events in order: the SQL it ran, or `close`.
function eventsByConnection(): string[][] {
  const run = vi.spyOn(Database.prototype, 'run');
  const close = vi.spyOn(Database.prototype, 'close');
  try {
    const recorded: {
      readonly connection: unknown;
      readonly event: string;
      readonly order: number;
    }[] = [];
    open();
    run.mock.calls.forEach(([sql], index) => {
      recorded.push({
        connection: run.mock.contexts[index],
        event: sql,
        order: run.mock.invocationCallOrder[index] ?? 0,
      });
    });
    close.mock.contexts.forEach((connection, index) => {
      recorded.push({
        connection,
        event: 'close',
        order: close.mock.invocationCallOrder[index] ?? 0,
      });
    });
    const byConnection = new Map<unknown, string[]>();
    for (const { connection, event } of recorded.toSorted((a, b) => a.order - b.order)) {
      byConnection.set(connection, [...(byConnection.get(connection) ?? []), event]);
    }
    return [...byConnection.values()];
  } finally {
    run.mockRestore();
    close.mockRestore();
  }
}

// The events of a connection up to its first checkpoint or close, either of which can checkpoint.
const beforeFirstCheckpoint = (events: readonly string[]): readonly string[] => {
  const first = events.findIndex(
    (event) => event === 'close' || event.startsWith('PRAGMA wal_checkpoint'),
  );
  return first === -1 ? events : events.slice(0, first);
};

test.each([
  [
    "a later version's log, checkpointed before it moves",
    () => {
      writeCrashedLog((writer) => {
        writer.run('CREATE TABLE later (x)');
        writer.run('PRAGMA user_version = 99');
      });
    },
  ],
  [
    'a log with no log identity',
    () => {
      mkdirSync(paths.logFolder);
      const database = connect(paths.log, true);
      database.run('PRAGMA user_version = 1');
      database.close();
    },
  ],
  [
    'a log that fails quick_check',
    () => {
      writeLog(paths.logFolder, 200);
      damagePage(paths.log, pageCount(paths.log));
    },
  ],
  [
    'a finished log.next a crash left',
    () => {
      moveNewerAside();
      renameSync(paths.logFolder, paths.nextLogFolder);
    },
  ],
])('opening %s flushes the drive on every connection before it can checkpoint', (_name, make) => {
  make();
  const connections = eventsByConnection();
  expect(connections.length).toBeGreaterThan(1);
  for (const events of connections) {
    expect(beforeFirstCheckpoint(events)).toEqual(
      expect.arrayContaining(['PRAGMA fullfsync = ON', 'PRAGMA checkpoint_fullfsync = ON']),
    );
  }
});

test('a log whose user_version is negative, a damaged header, is moved aside as SQLITE_CORRUPT', () => {
  writeLog(paths.logFolder, 1);
  const database = connect(paths.log);
  database.run('PRAGMA user_version = -1');
  database.close();
  expect(open().identity.origin).toEqual({
    cause: 'SQLITE_CORRUPT',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
});

test('a log exactly one migration newer than this version knows is moved aside', () => {
  writeLog(paths.logFolder, 1);
  const database = connect(paths.log);
  database.run(`PRAGMA user_version = ${latestMigration + 1}`);
  database.close();
  expect(open().identity.origin).toEqual({
    found: latestMigration + 1,
    kind: 'moved-aside-newer',
    movedAside: movedName,
  });
});

test('a corrupt marker whose text is not a SQLite code moves the log aside as SQLITE_CORRUPT', () => {
  writeLog(paths.logFolder, 1);
  writeFileSync(join(paths.logFolder, 'corrupt'), 'not a code\n');
  expect(open().identity.origin).toEqual({
    cause: 'SQLITE_CORRUPT',
    kind: 'moved-aside-unreadable',
    movedAside: movedName,
  });
});

test('a moved-aside folder the live log names is kept at the next start, even when it is empty', () => {
  // An empty log/ moves aside as an empty folder, which the new log names.
  mkdirSync(paths.logFolder);
  expect(open().identity.origin).toMatchObject({ movedAside: movedName });
  closeAll();
  open('2026-12-01T00:00:00.000Z');
  expect(movedFolders()).toEqual([movedName]);
});

test('an empty moved-aside folder no log names is kept', () => {
  mkdirSync(paths.logFolder);
  open();
  closeAll();
  mkdirSync(join(paths.movedAside, 'left-by-a-crash'));
  open('2026-12-01T00:00:00.000Z');
  expect(movedFolders()).toEqual([movedName, 'left-by-a-crash']);
});

test.skipIf(!modeBlocks)(
  'an empty moved-aside folder survives a restart whose live log is unreadable',
  () => {
    mkdirSync(paths.logFolder);
    open();
    closeAll();
    chmodSync(paths.log, 0o000);
    try {
      expect(() => open('2026-12-01T00:00:00.000Z')).toThrow();
      expect(movedFolders()).toEqual([movedName]);
    } finally {
      chmodSync(paths.log, 0o600);
    }
  },
);

test('a log it has just built and cannot keep makes it give up, building no second one', () => {
  // Every log it builds fails its check.
  // oxlint-disable-next-line typescript/unbound-method -- called with its own `this` below.
  const { query } = Database.prototype;
  const spy = vi.spyOn(Database.prototype, 'query');
  spy.mockImplementation(function failingQuickCheck(this: Database, sql: string) {
    if (sql === 'PRAGMA quick_check') {
      return { all: () => [{ quick_check: 'page 2 is never used' }] } as never;
    }
    return query.call(this, sql);
  });
  try {
    expect(() => open()).toThrow(/built a new state-shift log .* and could not open it/);
  } finally {
    spy.mockRestore();
  }
  expect(movedFolders()).toEqual([]);
});

test('a later log another connection holds open is checkpointed, so its database alone holds every entry', () => {
  writeCrashedLog((writer) => {
    writer.run('CREATE TABLE later (x)');
    writer.run('INSERT INTO later VALUES (42)');
    writer.run('PRAGMA user_version = 99');
  });
  // A reader that stays open keeps the move's own close from checkpointing the write-ahead log.
  const holder = connect(paths.log);
  holder.query('SELECT 1 FROM sqlite_schema').get();
  try {
    open();
    const alone = join(scratch, 'alone');
    mkdirSync(alone);
    copyFileSync(join(paths.movedAside, movedName, 'agent.db'), join(alone, 'agent.db'));
    const copy = connect(join(alone, 'agent.db'));
    try {
      expect(copy.query('SELECT x FROM later').get()).toEqual({ x: 42 });
    } finally {
      copy.close();
    }
  } finally {
    holder.close();
  }
});

test('every entry carries a digest chained from the one before it, which a reopen keeps', () => {
  const log = open();
  for (const label of ['a', 'b', 'c']) {
    log.append(entry(label));
  }
  const entries = log.readSince(0, 10);
  expect(entries.map((read) => read.digest)).toEqual([
    expect.stringMatching(/^[0-9a-f]{64}$/u),
    expect.stringMatching(/^[0-9a-f]{64}$/u),
    expect.stringMatching(/^[0-9a-f]{64}$/u),
  ]);
  expect(verifyChain(undefined, entries)).toBeUndefined();
  closeAll();
  const again = open();
  expect(again.readSince(0, 10)).toEqual(entries);
  again.append(entry('d'));
  expect(verifyChain(undefined, again.readSince(0, 10))).toBeUndefined();
});

test('two entries with the same content at different places carry different digests', () => {
  const log = open();
  const first = log.append(entry('same'));
  const second = log.append(entry('same'));
  expect(second.digest).not.toBe(first.digest);
});

test('entries a log held before it had digests take them in sequence order when it opens', () => {
  writeLog(paths.logFolder, 3);
  const log = open();
  const entries = log.readSince(0, 10);
  expect(entries.map((read) => read.sequence)).toEqual([1, 2, 3]);
  expect(verifyChain(undefined, entries)).toBeUndefined();
  log.append(entry('next'));
  expect(verifyChain(undefined, log.readSince(0, 10))).toBeUndefined();
});

test('entryAt reads one entry with its digest, and lastSequence the last one held', () => {
  const log = open();
  expect(log.lastSequence()).toBe(0);
  expect(log.entryAt(1)).toBeUndefined();
  const first = log.append(entry('a'));
  log.append(entry('b'));
  expect(log.lastSequence()).toBe(2);
  expect(log.entryAt(1)).toEqual(first);
  expect(log.entryAt(3)).toBeUndefined();
});

test('latestObserved reads the newest observed entry of each provider', () => {
  const log = open();
  const observed = (provider: string, version: number) =>
    log.append({
      kind: 'observed',
      occurredAt: at,
      payload: { provider, status: 'captured', version },
    });
  observed('brew', 1);
  observed('git', 1);
  const brew = observed('brew', 2);
  const latest = log.latestObserved();
  expect([...latest.keys()].toSorted()).toEqual(['brew', 'git']);
  expect(latest.get('brew')).toEqual(brew);
  expect(latest.get('git')?.payload).toEqual({ provider: 'git', status: 'captured', version: 1 });
});

test('latestObserved keeps the newest observed entry of each provider over many appends and across a reopen', () => {
  const log = open();
  const newest = new Map<string, LogEntry>();
  for (let index = 0; index < 500; index += 1) {
    const provider = `provider-${index % 7}`;
    newest.set(
      provider,
      log.append({ kind: 'observed', occurredAt: at, payload: { provider, version: index } }),
    );
  }
  log.append({ kind: 'observed', occurredAt: at, payload: { provider: 7, version: 0 } });
  log.append({ kind: 'observed', occurredAt: at, payload: ['provider-0'] });
  expect(log.latestObserved()).toEqual(newest);
  closeAll();
  const reopened = open();
  expect(reopened.latestObserved()).toEqual(newest);
  const later = reopened.append({
    kind: 'observed',
    occurredAt: at,
    payload: { provider: 'provider-3', version: 500 },
  });
  expect(reopened.latestObserved().get('provider-3')).toEqual(later);
  expect(reopened.latestObserved().size).toBe(7);
  // Each of the 500 appends waits for a durable write.
}, 30_000);

test('a conflict moves the log aside and starts a new log identity whose origin names the folder', () => {
  const log = open();
  const { identity } = log.identity;
  log.append(entry('before'));
  opened.splice(0);
  const later = '2026-12-01T10:00:00.000Z';
  const fresh = moveAsideForConflict(log, { now: later, paths, platform });
  opened.push(fresh);
  expect(log.readiness()).toMatch(/closed/u);
  expect(fresh.identity.identity).not.toBe(identity);
  expect(fresh.identity.createdAt).toBe(later);
  expect(fresh.identity.origin).toEqual({
    kind: 'moved-aside-conflict',
    movedAside: '2026-12-01T10-00-00.000Z',
  });
  expect(fresh.readSince(0, 10)).toEqual([]);
  expect(readdirSync(join(paths.movedAside, '2026-12-01T10-00-00.000Z'))).toEqual(['agent.db']);
  closeAll();
  const reopened = open();
  expect(reopened.identity).toEqual(fresh.identity);
});

test('the log refuses an entry of a kind its version does not know, and writes nothing', () => {
  const log = open();
  log.append(entry('kept'));
  const unknown = { ...entry('later'), kind: 'restored' } as unknown as Parameters<
    LocalLog['append']
  >[0];
  expect(() => log.append(unknown)).toThrow(/entry kinds its version knows/u);
  expect(log.lastSequence()).toBe(1);
  expect(log.readiness()).toBeUndefined();
});

const runA = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const runB = '1c4a8d63-7b4f-4d2f-8e66-3a1b7c2d9e5f';
const runEntry = (payload: Record<string, unknown>) => ({
  kind: 'run' as const,
  occurredAt: at,
  payload: payload as never,
});

test('a run’s entries read back by the run they name, in sequence order', () => {
  const log = open();
  log.append(runEntry({ event: 'accepted', operations: ['a:1'], run: runA }));
  log.append(entry('between'));
  log.append(runEntry({ event: 'accepted', operations: ['b:1'], run: runB }));
  log.append({
    kind: 'operation',
    occurredAt: at,
    payload: { operation: 'a:1', run: runA, status: 'working' },
  });
  log.append(runEntry({ event: 'ended', run: runA }));
  expect(log.runEntries(runA).map((read) => read.sequence)).toEqual([1, 4, 5]);
  expect(log.runEntries(runB).map((read) => read.sequence)).toEqual([3]);
  expect(log.runEntries('2d5b9e74-8c5a-4e3a-9f77-4b2c8d3eaf60')).toEqual([]);
});

test('the runs accepted and not ended read back in the order they were accepted', () => {
  const log = open();
  const runC = '2d5b9e74-8c5a-4e3a-9f77-4b2c8d3eaf60';
  log.append(runEntry({ event: 'accepted', operations: ['b:1'], run: runB }));
  log.append(runEntry({ event: 'accepted', operations: ['a:1'], run: runA }));
  log.append(runEntry({ event: 'withdrawn', run: runC }));
  expect(log.unendedRuns()).toEqual([runB, runA]);
  log.append(runEntry({ event: 'ended', run: runB }));
  expect(log.unendedRuns()).toEqual([runA]);
});

test('an Agent upgrades a run log without replacing its identity, entries or digest chain', () => {
  const folder = paths.logFolder;
  const identity = writeLog(folder, 0);
  const old = connect(join(folder, 'agent.db'));
  const accepted = {
    kind: 'run' as const,
    occurredAt: at,
    payload: { event: 'accepted', operations: ['a:1'], run: crypto.randomUUID() },
    sequence: 1,
  };
  const digest = entryDigest(undefined, accepted);
  try {
    for (const migration of migrations.slice(1, 3)) {
      old.run(migration.sql);
    }
    old.run('PRAGMA user_version = 3');
    old
      .query('INSERT INTO log_entry VALUES (1, ?, ?, ?, ?)')
      .run(at, accepted.kind, JSON.stringify(accepted.payload), digest);
    expect(() =>
      old.query("INSERT INTO log_entry VALUES (2, ?, 'activity', '{}', ?)").run(at, digest),
    ).toThrow();
  } finally {
    old.close();
  }
  const log = open();
  expect(log.identity.identity).toBe(identity);
  expect(log.runEntries(accepted.payload.run)).toEqual([{ ...accepted, digest }]);
  log.append({
    kind: 'activity',
    occurredAt: now,
    payload: { event: 'held', reason: 'needs sudo', subject: 'a:1' },
  });
  expect(verifyChain(undefined, log.readSince(0, 2))).toBeUndefined();
  expect(log.unendedRuns()).toEqual([accepted.payload.run]);
});

test('a native job survives startup and resumes evidence import for each installation', () => {
  const log = open();
  const payload = {
    event: 'started',
    installation: 'first',
    name: 'backup',
    scheduledAt: at,
    startedAt: at,
  };
  log.append({ kind: 'occurrence', occurredAt: at, payload });
  closeAll();
  const resumed = open();
  settleRunsAtStart(resumed, now);
  expect(resumed.readSince(0, 10)).toMatchObject([{ kind: 'occurrence', payload }]);
  resumed.append({
    kind: 'occurrence',
    occurredAt: now,
    payload: { ...payload, event: 'completed', exitCode: 0, finishedAt: now },
  });
  expect(resumed.occurrenceCount('first')).toBe(2);
  expect(resumed.occurrenceCount('second')).toBe(0);
  expect(verifyChain(undefined, resumed.readSince(0, 10))).toBeUndefined();
});
