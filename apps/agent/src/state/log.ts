import { constants as sqliteConstants, Database, SQLiteError } from 'bun:sqlite';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { logIdentitySchema, newLogIdentity } from '@handspike/api/identity.js';
import type { LogIdentity } from '@handspike/api/identity.js';
import { canonicalJson } from '@handspike/api/json.js';
import type { JsonValue } from '@handspike/api/json.js';
import type { LogOrigin, EntryKind } from '@handspike/api/report.js';
import { entryDigest, entryKinds } from '@handspike/api/report.js';
import { syncFolder } from '@handspike/service/durable.js';
import { assertInstant, migrate, userVersion } from '@handspike/service/migrations.js';

import { errorCode, occupied } from './file-system.js';
import type { AgentStatePaths } from './folder.js';
import { latestMigration, migrations } from './migrations.js';

// The Agent's local state-shift log: an append-only record of every change to its
// Node's state, which the Agent replays to the Hub when it reports. Each entry carries
// its digest, `entryDigest` of `@handspike/api/report.js`, chained from the entry before it and
// computed in the transaction that appends it. The check-in loop (`../report/check-in.ts`) reports
// it; this store records and reads, and moves the log aside when the Agent's log and the Hub's fork.
//
// The log lives in its own folder, `log/`: the database `agent.db` and SQLite's `-wal`, `-shm`, and
// `-journal` files beside it. The folder is the unit that moves, so the database and its sidecars
// always move together.
//
// Every connection sets `synchronous = FULL`, `fullfsync = ON`, and `checkpoint_fullfsync = ON` as
// it opens, before it can checkpoint or close, and every connection that writes the log also sets
// `journal_mode = WAL`. So an entry `append` returned has reached the disk and survives a power
// loss, and so does every checkpoint, the one a close runs included. The two `fullfsync` settings
// make SQLite flush the drive's cache on macOS, where a plain `fsync` does not, and do nothing
// elsewhere. None of the three changes the file, so they are safe on a log this version cannot
// read. Every time is an ISO 8601 instant in UTC with milliseconds, the form
// `Date.prototype.toISOString` writes, and the store refuses any other, as the Hub's stores do.

/** One change to the Node's state, as the Agent records it. */
export type LogEntryInput = {
  /** When the Agent recorded the change. */
  readonly occurredAt: string;
  /**
   * What kind of change it is: `observed`, one capture source's new capture result, or `run` and
   * `operation`, a run's statuses, or `activity`, an independent attempt or hold transition,
   * or `occurrence`, evidence of scheduled work.
   * The log refuses any kind its version does not know.
   */
  readonly kind: EntryKind;
  readonly payload: JsonValue;
};

/** A recorded entry, with the sequence the log gave it. */
export type LogEntry = LogEntryInput & {
  /** The entry's number in its log: a safe integer from 1, never handed out twice. */
  readonly sequence: number;
  /** `entryDigest` over the digest of the entry before it, or nothing for the first, and the entry. */
  readonly digest: string;
};

/**
 * Why the log was created from scratch, recorded once with the log identity. The Agent reports it
 * with the identity, so the Hub can record the gap in the Node's history.
 */
export type { LogOrigin } from '@handspike/api/report.js';

/** The identity of the open log and how it came to be. */
export type LogIdentityRecord = {
  readonly identity: LogIdentity;
  /** When the log was created. */
  readonly createdAt: string;
  readonly origin: LogOrigin;
};

/** The open state-shift log. */
export type LocalLog = {
  /** The log's identity and origin, fixed for the life of the log. */
  readonly identity: LogIdentityRecord;
  /**
   * Appends an entry under the next sequence, with its digest chained from the entry before it, and
   * returns it once its commit has reached the disk.
   * Throws `RangeError` for a time not in `toISOString` form, and `TypeError` for a payload JSON
   * cannot carry exactly, writing nothing for either. Corruption found here marks the log corrupt
   * (see `isCorruption`) and throws.
   */
  readonly append: (entry: LogEntryInput) => LogEntry;
  /**
   * The entries after `sequence`, in sequence order, at most `limit` of them. `readSince(0, n)`
   * reads from the first entry the log still holds. Corruption found here marks the log corrupt and
   * throws.
   */
  readonly readSince: (sequence: number, limit: number) => readonly LogEntry[];
  /** The entry at `sequence`, or `undefined` when the log holds none there. */
  readonly entryAt: (sequence: number) => LogEntry | undefined;
  /** The sequence of the last entry, or 0 for a log that holds none. */
  readonly lastSequence: () => number;
  /**
   * The newest `observed` entry of each capture source the log has observed, by the source its payload
   * names, which capture compares a new result with. It is read from the database once, when the
   * log opens, and kept up to date by `append`, so its cost does not grow with the log.
   */
  readonly latestObserved: () => ReadonlyMap<string, LogEntry>;
  /**
   * The `run` and `operation` entries that name the run `run`, in sequence order: the Agent's only
   * record of what it accepted, withdrew, and did of a run. Read through an index on
   * the run, so its cost does not grow with the log.
   */
  readonly runEntries: (run: string) => readonly LogEntry[];
  /** The last independent hold transition for this subject, including clearance. */
  readonly lastHold: (subject: string) => LogEntry | undefined;
  /**
   * The last entry that ends an attempt at `subject`, an independent one or one of a pushed run. An
   * operation that was skipped was no attempt. No index serves it, so it reads the whole log.
   */
  readonly lastOutcome: (subject: string) => LogEntry | undefined;
  /** Entries imported from this installation's append-only evidence file into this log. */
  readonly occurrenceCount: (installation: string) => number;
  /** Independent starts with no outcome in this log, in start order. */
  readonly unfinishedActivity: () => readonly LogEntry[];
  /** The runs the log holds as accepted and not ended, in the order they were accepted. */
  readonly unendedRuns: () => readonly string[];
  /**
   * Why the log cannot serve, in one sentence, or `undefined` when it is open and not marked
   * corrupt. It is at the latest migration from the open on. Health answers 503 with the sentence.
   */
  readonly readiness: () => string | undefined;
  readonly close: () => void;
};

/**
 * Whether a SQLite error is corruption: its primary result code, the low eight bits of `errno` on
 * Bun's `SQLiteError`, is `SQLITE_CORRUPT` (11) or `SQLITE_NOTADB` (26). Bun reports the primary
 * code alone, but masking keeps an extended code, should one arrive, in its class. Any other error
 * is not, and moves nothing.
 */
export function isCorruption(error: unknown): boolean {
  return primaryCorruptionCode(error) !== undefined;
}

// The primary result codes `isCorruption` accepts, by number.
const corruptionCodes: ReadonlyMap<number, string> = new Map([
  [11, 'SQLITE_CORRUPT'],
  [26, 'SQLITE_NOTADB'],
]);

/** The name of the primary corruption code of a SQLite error, or `undefined` when it is not one. */
export function primaryCorruptionCode(error: unknown): string | undefined {
  if (!(error instanceof SQLiteError) || typeof error.errno !== 'number') {
    return undefined;
  }
  return corruptionCodes.get(error.errno % 256);
}

/** What `openLocalLog` needs. */
export type OpenLocalLogOptions = {
  readonly paths: AgentStatePaths;
  /** The instant of the open, in `toISOString` form, for a new log's `createdAt`. */
  readonly now: string;
  /** The platform, which picks how `syncFolder` flushes. */
  readonly platform: NodeJS.Platform;
};

/** How long, in milliseconds, a statement waits for another connection's lock. */
const busyTimeout = 5000;

/**
 * Opens an existing database file without creating it, its syncs set as the module comment says
 * before anything can checkpoint. The write-ahead log is not kept once the last connection closes,
 * which macOS's SQLite does by default, so a closed database is one file. The kept desired state
 * (`./kept.ts`) opens its database through it too.
 */
export function connect(path: string): Database {
  const database = new Database(path, { create: false, readwrite: true, strict: true });
  try {
    database.fileControl(sqliteConstants.SQLITE_FCNTL_PERSIST_WAL, 0);
    database.run(`PRAGMA busy_timeout = ${busyTimeout}`);
    database.run('PRAGMA synchronous = FULL');
    database.run('PRAGMA fullfsync = ON');
    database.run('PRAGMA checkpoint_fullfsync = ON');
  } catch (error) {
    database.close();
    throw error;
  }
  return database;
}

// The journal mode of every connection that writes the log; `connect` sets the syncs. See the
// module comment.
function useLogSettings(database: Database): void {
  database.run('PRAGMA journal_mode = WAL');
}

// Whether the database holds its log identity row, looking the table up first so a missing table
// never throws.
function holdsIdentity(database: Database): boolean {
  const table = database
    .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'log_identity'")
    .get();
  return table !== null && database.query('SELECT 1 FROM log_identity').get() !== null;
}

// Whether the database file at `path` opens and holds its log identity row. A missing or corrupt
// file holds none; any other failure, such as a file the Agent cannot open for now, throws, so a
// finished replacement is never discarded for a fault that passes.
function fileHoldsIdentity(path: string): boolean {
  if (!existsSync(path)) {
    return false;
  }
  try {
    const database = connect(path);
    try {
      return holdsIdentity(database);
    } finally {
      database.close();
    }
  } catch (error) {
    if (isCorruption(error)) {
      return false;
    }
    throw error;
  }
}

type IdentityRow = {
  identity: string;
  created_at: string;
  origin: string;
  moved_aside: string | null;
  found: number | null;
  cause: string | null;
};

function readOrigin(row: IdentityRow): LogOrigin {
  if (row.origin === 'first-start') {
    return { kind: 'first-start' };
  }
  if (row.origin === 'moved-aside-newer' && row.moved_aside !== null && row.found !== null) {
    return { found: row.found, kind: 'moved-aside-newer', movedAside: row.moved_aside };
  }
  if (row.origin === 'moved-aside-unreadable' && row.moved_aside !== null && row.cause !== null) {
    return { cause: row.cause, kind: 'moved-aside-unreadable', movedAside: row.moved_aside };
  }
  if (row.origin === 'moved-aside-conflict' && row.moved_aside !== null) {
    return { kind: 'moved-aside-conflict', movedAside: row.moved_aside };
  }
  throw new TypeError(
    `The log identity's origin ${JSON.stringify(row.origin)} is not one this Agent knows.`,
  );
}

function readIdentity(database: Database): LogIdentityRecord {
  const row = database
    .query<IdentityRow, []>(
      'SELECT identity, created_at, origin, moved_aside, found, cause FROM log_identity',
    )
    .get();
  if (row === null) {
    throw new TypeError('The state-shift log holds no log identity.');
  }
  return {
    createdAt: row.created_at,
    identity: logIdentitySchema.parse(row.identity),
    origin: readOrigin(row),
  };
}

/** Why a log is to be moved aside: a `LogOrigin` before the folder it moves to is named. */
type MoveReason =
  | { readonly kind: 'moved-aside-newer'; readonly found: number }
  | { readonly kind: 'moved-aside-unreadable'; readonly cause: string }
  | { readonly kind: 'moved-aside-conflict' };

/** What `inspect` found in `log/`. */
type Inspection =
  | { readonly kind: 'absent' }
  | { readonly kind: 'move'; readonly reason: MoveReason }
  | { readonly kind: 'keep'; readonly database: Database; readonly identity: LogIdentityRecord };

const unreadable = (cause: string): Inspection => ({
  kind: 'move',
  reason: { cause, kind: 'moved-aside-unreadable' },
});

// The marker a corruption found after open left in `log/`, as the code it holds.
function readMarker(paths: AgentStatePaths): string | undefined {
  let text: string;
  try {
    text = readFileSync(join(paths.logFolder, corruptMarker), 'utf8').trim();
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  return /^SQLITE_[A-Z_]+$/u.test(text) ? text : 'SQLITE_CORRUPT';
}

/** The file corruption found after open leaves in `log/`, holding the error's code. */
const corruptMarker = 'corrupt';

/**
 * Closes SQLite's files beside the database at `path` to other accounts, as the Hub's
 * `openDatabase` does, since SQLite reuses one a crash left as it is.
 */
export function closeSidecars(path: string): void {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      chmodSync(`${path}${suffix}`, 0o600);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') {
        throw error;
      }
    }
  }
}

// Reads the live log and says whether it is kept, moved aside, or absent. A kept log comes back
// open, checked, and migrated; every other connection is closed.
function inspect(paths: AgentStatePaths): Inspection {
  if (!occupied(paths.logFolder)) {
    return { kind: 'absent' };
  }
  const marker = readMarker(paths);
  if (marker !== undefined) {
    return unreadable(marker);
  }
  closeSidecars(paths.log);
  if (!occupied(paths.log)) {
    return unreadable('no-log-identity');
  }
  let database: Database | undefined;
  try {
    database = connect(paths.log);
    const found = userVersion(database);
    if (found > latestMigration) {
      try {
        database.run('PRAGMA wal_checkpoint(TRUNCATE)');
      } catch {
        // The `-wal` file then moves with the database, in the same folder.
      }
      database.close();
      return { kind: 'move', reason: { found, kind: 'moved-aside-newer' } };
    }
    if (found < 0) {
      database.close();
      return unreadable('SQLITE_CORRUPT');
    }
    if (found === 0 || !holdsIdentity(database)) {
      database.close();
      return unreadable('no-log-identity');
    }
    const check = database.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
    if (check.length !== 1 || check[0]?.quick_check !== 'ok') {
      database.close();
      return unreadable('SQLITE_CORRUPT');
    }
    useLogSettings(database);
    const identity = readIdentity(database);
    migrate(database, migrations);
    fillDigests(database);
    return { database, identity, kind: 'keep' };
  } catch (error) {
    database?.close();
    const code = primaryCorruptionCode(error);
    if (code !== undefined) {
      return unreadable(code);
    }
    throw error;
  }
}

// Finishes or removes what a crash in the middle of a move left; see `openLocalLog`. It never
// deletes anything under `moved-aside/`.
function recover(paths: AgentStatePaths, platform: NodeJS.Platform): void {
  if (occupied(paths.nextLogFolder)) {
    if (!occupied(paths.logFolder) && fileHoldsIdentity(join(paths.nextLogFolder, 'agent.db'))) {
      renameSync(paths.nextLogFolder, paths.logFolder);
    } else {
      rmSync(paths.nextLogFolder, { recursive: true });
    }
    syncFolder(paths.folder, platform);
  }
}

// Step 1 of a move: makes the folder the old log moves into, named for `now`, and gives its name.
function makeDestination(paths: AgentStatePaths, now: string, platform: NodeJS.Platform): string {
  const base = now.replaceAll(':', '-');
  for (let count = 1; ; count += 1) {
    const name = count === 1 ? base : `${base}-${count}`;
    try {
      mkdirSync(join(paths.movedAside, name), { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        continue;
      }
      throw error;
    }
    syncFolder(paths.movedAside, platform);
    return name;
  }
}

// Step 2: builds a new log in `log.next/`, its migrations and its identity in one transaction, and
// puts it on the disk with no connection open.
function buildNext(
  paths: AgentStatePaths,
  now: string,
  origin: LogOrigin,
  platform: NodeJS.Platform,
): void {
  mkdirSync(paths.nextLogFolder, { mode: 0o700 });
  const path = join(paths.nextLogFolder, 'agent.db');
  closeSync(openSync(path, 'wx', 0o600));
  const database = connect(path);
  try {
    useLogSettings(database);
    database.run('BEGIN IMMEDIATE');
    for (const migration of migrations) {
      database.run(migration.sql);
      // `PRAGMA` takes no bound parameter; the number is the migration's own integer.
      database.run(`PRAGMA user_version = ${migration.number}`);
    }
    database
      .query(
        'INSERT INTO log_identity (singleton, identity, created_at, origin, moved_aside, found, cause) VALUES (1, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        newLogIdentity(),
        now,
        origin.kind,
        origin.kind === 'first-start' ? null : origin.movedAside,
        origin.kind === 'moved-aside-newer' ? origin.found : null,
        origin.kind === 'moved-aside-unreadable' ? origin.cause : null,
      );
    database.run('COMMIT');
  } catch (error) {
    if (database.inTransaction) {
      database.run('ROLLBACK');
    }
    throw error;
  } finally {
    database.close();
  }
  syncFolder(paths.nextLogFolder, platform);
  syncFolder(paths.folder, platform);
}

// Moves the live log aside for `reason`, or starts the first one, and puts a new log in its place.
function replaceLog(
  paths: AgentStatePaths,
  now: string,
  reason: MoveReason | undefined,
  platform: NodeJS.Platform,
): void {
  if (reason === undefined) {
    buildNext(paths, now, { kind: 'first-start' }, platform);
  } else {
    const movedAside = makeDestination(paths, now, platform);
    buildNext(paths, now, { ...reason, movedAside }, platform);
    renameSync(paths.logFolder, join(paths.movedAside, movedAside));
    syncFolder(paths.movedAside, platform);
    syncFolder(paths.folder, platform);
  }
  renameSync(paths.nextLogFolder, paths.logFolder);
  syncFolder(paths.folder, platform);
}

// The open log over a connection `inspect` kept.
function openedLog(
  paths: AgentStatePaths,
  database: Database,
  identity: LogIdentityRecord,
): LocalLog {
  let corruption: string | undefined;
  let closed = false;

  // Marks the log corrupt when `error` is corruption, then rethrows it.
  const fail = (error: unknown): never => {
    const code = primaryCorruptionCode(error);
    if (code !== undefined) {
      corruption = code;
      try {
        writeFileSync(join(paths.logFolder, corruptMarker), code, { mode: 0o600 });
      } catch {
        // The marker is a fast path; the next start's own check finds the same damage.
      }
    }
    throw error;
  };

  const last = database.query<{ sequence: number; digest: string }, []>(
    'SELECT sequence, digest FROM log_entry ORDER BY sequence DESC LIMIT 1',
  );
  const insert = database.query<never, [number, string, string, string, string]>(
    'INSERT INTO log_entry (sequence, occurred_at, kind, payload, digest) VALUES (?, ?, ?, ?, ?)',
  );
  const select = database.query<EntryRow, [number, number]>(
    `SELECT ${entryColumns} FROM log_entry WHERE sequence > ? ORDER BY sequence LIMIT ?`,
  );
  const selectAt = database.query<EntryRow, [number]>(
    `SELECT ${entryColumns} FROM log_entry WHERE sequence = ?`,
  );
  // The newest entry per provider: `MAX` in an aggregate makes SQLite take the other columns from
  // the row that holds the maximum.
  const selectObserved = database.query<EntryRow & { provider: string }, []>(
    `SELECT ${entryColumns}, json_extract(payload, '$.provider') AS provider, MAX(sequence) FROM log_entry WHERE kind = 'observed' AND json_type(payload, '$.provider') = 'text' GROUP BY provider`,
  );
  // A run's entries, through the index migration 3 builds; its expression and its WHERE are the
  // index's own, so SQLite uses it.
  const selectRun = database.query<EntryRow, [string]>(
    `SELECT ${entryColumns} FROM log_entry WHERE kind IN ('run', 'operation') AND json_extract(payload, '$.run') = ? ORDER BY sequence`,
  );
  const selectUnended = database.query<{ run: string }, []>(
    `SELECT json_extract(payload, '$.run') AS run FROM log_entry WHERE kind = 'run' GROUP BY run HAVING SUM(json_extract(payload, '$.event') = 'accepted') > 0 AND SUM(json_extract(payload, '$.event') = 'ended') = 0 ORDER BY MIN(sequence)`,
  );
  const selectHold = database.query<EntryRow, [string]>(
    `SELECT ${entryColumns} FROM log_entry
      WHERE kind = 'activity' AND json_extract(payload, '$.event') IN ('held','hold-changed','cleared')
        AND json_extract(payload, '$.subject') = ? ORDER BY sequence DESC LIMIT 1`,
  );
  const selectOutcome = database.query<EntryRow, [string]>(
    `SELECT ${entryColumns} FROM log_entry
      WHERE (kind = 'activity' AND json_extract(payload, '$.attempt') IS NOT NULL
          AND json_extract(payload, '$.subject') = ?1)
        OR (kind = 'operation' AND json_extract(payload, '$.status') IN ('completed','failed')
          AND json_extract(payload, '$.operation') = ?1)
      ORDER BY sequence DESC LIMIT 1`,
  );
  // Match the integer affinity of sequence in the index and its lookup. A bare
  // json_extract otherwise makes SQLite scan the outcomes once per start.
  const unfinished = database.query<EntryRow, []>(
    `SELECT ${entryColumns} FROM log_entry AS start
      WHERE kind = 'activity' AND json_extract(payload, '$.event') = 'started'
      AND NOT EXISTS (SELECT 1 FROM log_entry AS outcome WHERE outcome.kind = 'activity'
        AND CAST(json_extract(outcome.payload, '$.attempt') AS INTEGER) = start.sequence)
      ORDER BY sequence`,
  );
  const imported = database.query<{ count: number }, [string]>(
    `SELECT COUNT(*) AS count FROM log_entry
     WHERE kind = 'occurrence' AND json_extract(payload, '$.installation') = ?`,
  );
  const statements = [
    imported,
    unfinished,
    selectHold,
    selectOutcome,
    last,
    insert,
    select,
    selectAt,
    selectObserved,
    selectRun,
    selectUnended,
  ];

  // Reads the next sequence and the digest before it, and inserts, in one write transaction.
  const appendOne = database.transaction((input: LogEntryInput, payload: string): LogEntry => {
    const before = last.get();
    const sequence = (before?.sequence ?? 0) + 1;
    const digest = entryDigest(before?.digest, { ...input, sequence });
    insert.run(sequence, input.occurredAt, input.kind, payload, digest);
    return { ...input, digest, sequence };
  });

  // Runs a read, marking the log corrupt when it finds corruption.
  const reading = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      return fail(error);
    }
  };

  // The log is the only writer under the state folder's lock, so the map read here stays the
  // database's answer once `append` keeps it up to date.
  const latest = new Map(
    reading(() => selectObserved.all()).map((row) => [row.provider, readEntry(row)]),
  );

  return {
    append: (input) => {
      assertInstant('occurredAt', input.occurredAt);
      const payload = canonicalJson(input.payload, 'payload');
      let appended: LogEntry;
      try {
        appended = appendOne.immediate(input, payload);
      } catch (error) {
        return fail(error);
      }
      const source = observedSource(appended);
      if (source !== undefined) {
        latest.set(source, appended);
      }
      return appended;
    },
    close: () => {
      if (!closed) {
        closed = true;
        for (const statement of statements) {
          statement.finalize();
        }
        database.close();
      }
    },
    entryAt: (sequence) => {
      const row = reading(() => selectAt.get(sequence));
      return row === null ? undefined : readEntry(row);
    },
    identity,
    lastHold: (subject) => {
      const row = reading(() => selectHold.get(subject));
      return row === null ? undefined : readEntry(row);
    },
    lastOutcome: (subject) => {
      const row = reading(() => selectOutcome.get(subject));
      return row === null ? undefined : readEntry(row);
    },
    lastSequence: () => reading(() => last.get())?.sequence ?? 0,
    latestObserved: () => new Map(latest),
    occurrenceCount: (installation) => reading(() => imported.get(installation))?.count ?? 0,
    readSince: (sequence, limit) => {
      if (!Number.isSafeInteger(sequence) || sequence < 0) {
        throw new RangeError(`sequence must be a safe integer from 0, not ${sequence}.`);
      }
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError(`limit must be a safe integer from 1, not ${limit}.`);
      }
      return reading(() => select.all(sequence, limit)).map(readEntry);
    },
    readiness: () => {
      if (closed) {
        return 'The state-shift log is closed.';
      }
      // No check of the migration: `openLocalLog` migrated the log under the state folder's lock,
      // so no other version changes it while it is open.
      return corruption === undefined
        ? undefined
        : `The state-shift log is damaged (${corruption}); the Agent moves it aside at its next start.`;
    },
    runEntries: (run) => reading(() => selectRun.all(run)).map(readEntry),
    unendedRuns: () => reading(() => selectUnended.all()).map((row) => row.run),
    unfinishedActivity: () => reading(() => unfinished.all()).map(readEntry),
  };
}

// The capture source an `observed` entry's payload names, as `selectObserved` reads it: a string
// `provider` field of an object payload. Any other entry names none.
function observedSource({ kind, payload }: LogEntry): string | undefined {
  if (kind !== 'observed' || typeof payload !== 'object' || payload === null) {
    return undefined;
  }
  if (Array.isArray(payload) || !('provider' in payload)) {
    return undefined;
  }
  return typeof payload.provider === 'string' ? payload.provider : undefined;
}

type EntryRow = {
  sequence: number;
  occurred_at: string;
  kind: string;
  payload: string;
  digest: string;
};

const entryColumns = 'sequence, occurred_at, kind, payload, digest';

// An entry as the log holds it. The log holds only kinds this version writes, since a later
// version's log is moved aside before it is read; any other kind throws.
function readEntry(row: EntryRow): LogEntry {
  return {
    digest: row.digest,
    kind: readKind(row.kind),
    occurredAt: row.occurred_at,
    payload: readJson(row.payload),
    sequence: row.sequence,
  };
}

function readKind(kind: string): EntryKind {
  const known = entryKinds.find((each) => each === kind);
  if (known === undefined) {
    throw new TypeError(
      `The log entry's kind ${JSON.stringify(kind)} is not one this Agent knows.`,
    );
  }
  return known;
}

// Gives every entry written before the log had digests (migration 2) its digest, in sequence
// order, chained from the entry before it, in one write transaction. A log this version wrote has
// none to fill, and the query finds that at once.
function fillDigests(database: Database): void {
  const missing = database
    .query<EntryRow, []>(
      `SELECT ${entryColumns} FROM log_entry WHERE digest IS NULL ORDER BY sequence`,
    )
    .all();
  if (missing.length === 0) {
    return;
  }
  const previous = database.query<{ digest: string | null }, [number]>(
    'SELECT digest FROM log_entry WHERE sequence = ?',
  );
  const update = database.query('UPDATE log_entry SET digest = ? WHERE sequence = ?');
  database
    .transaction(() => {
      let before = previous.get((missing[0]?.sequence ?? 1) - 1)?.digest ?? undefined;
      for (const row of missing) {
        const digest = entryDigest(before, {
          kind: readKind(row.kind),
          occurredAt: row.occurred_at,
          payload: readJson(row.payload),
          sequence: row.sequence,
        });
        update.run(digest, row.sequence);
        before = digest;
      }
    })
    .immediate();
}

// Reads a payload the log wrote, which is JSON it checked, so the result is a `JsonValue`.
function readJson(text: string): JsonValue {
  const value: JsonValue = JSON.parse(text);
  return value;
}

// How many new logs `openLocalLog` builds before it gives up. One is all any path needs: a missing
// log, or one moved aside, is replaced once, and the log just built is kept. A log it has just built
// that it then cannot keep means something other than the log is wrong.
const replacementsAllowed = 1;

/**
 * Opens the state-shift log, under the state folder's lock, and returns it ready to append. A log
 * this version cannot read is moved aside and a new one created, with a new random log identity,
 * crash-safely: at every instant, either the old `log/` is whole and in place, or the moved copy is
 * whole in `moved-aside/` and a complete new log naming it waits in `log.next/` or is in place.
 * Every `fsync` below is `syncFolder` from `./durable.ts`, so on macOS each flushes the drive's
 * cache.
 *
 * Recovery first, from what a crash may have left:
 *
 * - `log/` and `log.next/` both there: the swap never began; remove `log.next/`.
 * - `log/` missing and `log.next/` there: if `log.next/agent.db` holds its `log_identity` row, the
 *   swap stopped after the old log moved; rename `log.next/` to `log/`. Otherwise it was never
 *   finished; remove it.
 * - Nothing under `moved-aside/` is ever removed. An empty folder there, left by a crash between
 *   making a destination and the rename, is harmless, and keeping every name means a name is
 *   never reused: any log, live or older, may name it as its origin.
 *
 * Then the live log:
 *
 * - No `log/`: build a new log with origin `first-start`, as below.
 * - `log/` holds a `corrupt` marker (see below): move it aside with origin
 *   `moved-aside-unreadable`, its `cause` the marker's code.
 * - Otherwise set the `-wal`, `-shm`, and `-journal` files that exist to mode 0600, as the Hub's
 *   `openDatabase` does, open `agent.db` without creating it, and read `user_version`. A missing
 *   `agent.db` counts as `user_version` 0.
 * - `user_version` above `latestMigration`: run `PRAGMA wal_checkpoint(TRUNCATE)` on it, with the
 *   syncs `connect` sets, so the moved copy is one file, close it, and move it aside with origin
 *   `moved-aside-newer`. A checkpoint that fails leaves the `-wal` file to move with the database,
 *   in the same folder.
 * - `user_version` below 0, which no version writes, so its header is damaged: move it aside with
 *   origin `moved-aside-unreadable` and cause `SQLITE_CORRUPT`.
 * - `user_version` 0, no `log_identity` table, or no row in it: move it aside with origin
 *   `moved-aside-unreadable` and cause `no-log-identity`. The table is looked up in
 *   `sqlite_schema` before its row is read, so a missing table never throws. A log this Agent
 *   builds gets its identity in the transaction that applies its first migration, so a log without
 *   one, such as an empty or missing `agent.db` in `log/`, was never finished.
 * - Otherwise run `PRAGMA quick_check`, read the identity row, migrate, and give every entry
 *   written before the log had digests its digest, in sequence order. A `quick_check` that
 *   answers anything but `ok` moves the log aside with cause `SQLITE_CORRUPT`. Reading the identity
 *   alone misses damage in the entries' pages, which `quick_check` finds; its cost grows with the
 *   log, which keeps every entry.
 *
 * An error `isCorruption` accepts, at any point from opening `log/agent.db` until this function
 * returns, moves the log aside with origin `moved-aside-unreadable`, its `cause` the error's code.
 * Any other failure, such as a permission refused, a lock held past the busy timeout, or a full
 * disk, throws and moves nothing, since the log may be whole.
 *
 * Moving aside and building a new log, in this order, each rename followed by an `fsync` of the
 * folder it changed:
 *
 * 1. Close every connection to the old log. Name the destination by an exclusive `mkdir` of
 *    `moved-aside/<instant>` with mode 0700, the instant in `toISOString` form with `:` replaced by
 *    `-`, adding `-2`, `-3`, and on while the name is taken, and `fsync` `moved-aside/`. The clock
 *    only names the folder; nothing relies on it moving forward.
 * 2. Build the new log in `log.next/` (mode 0700): create `agent.db`, apply every migration, and
 *    insert its `log_identity` row with the origin naming that folder, in one transaction. Close
 *    that connection, so its `-wal` and `-shm` files are checkpointed and gone and none follows a
 *    rename. Then `fsync` `log.next/` and the state folder, so the new log and its folder's name
 *    are on the disk before the old log moves.
 * 3. Rename `log/` onto the empty destination folder, moving the database and every sidecar at once.
 *    The rename changes two folders, so `fsync` both `moved-aside/` and the state folder.
 * 4. Rename `log.next/` to `log/` and `fsync` the state folder.
 * 5. Open the log afresh at `log/agent.db`.
 *
 * A first start runs steps 2, 4, and 5 alone. The credential store and the update record are never
 * moved: only `log/` is.
 *
 * After open, corruption found by `append` or `readSince` marks the log corrupt in memory, so
 * `readiness` answers, and writes a `corrupt` marker file into `log/` holding the error's code. The
 * marker is a fast path for the next start; the guarantee is the start's own check above, which
 * finds the same damage when the marker could not be written.
 */
export function openLocalLog({ now, paths, platform }: OpenLocalLogOptions): LocalLog {
  return openUnder({ now, paths, platform }, undefined);
}

/**
 * Closes `log`, moves it aside because the Agent's log and the Hub's have forked, and
 * opens a new log with a new log identity and origin `moved-aside-conflict`, naming the folder under
 * `moved-aside/` the old log went to. The move is `openLocalLog`'s, crash-safe in the same steps;
 * a crash in the middle leaves either the old log in place, which the next conflict moves, or the
 * new one. Nothing in the old log is changed or deleted.
 */
export function moveAsideForConflict(log: LocalLog, options: OpenLocalLogOptions): LocalLog {
  assertInstant('now', options.now);
  log.close();
  return openUnder(options, { kind: 'moved-aside-conflict' });
}

// `openLocalLog`, moving the live log aside first for `reason` when one is given.
function openUnder(
  { now, paths, platform }: OpenLocalLogOptions,
  reason: MoveReason | undefined,
): LocalLog {
  assertInstant('now', now);
  recover(paths, platform);
  if (reason !== undefined && occupied(paths.logFolder)) {
    replaceLog(paths, now, reason, platform);
  }
  for (let replaced = 0; ; replaced += 1) {
    const found = inspect(paths);
    if (found.kind === 'keep') {
      return openedLog(paths, found.database, found.identity);
    }
    if (replaced === replacementsAllowed) {
      throw new Error(
        `The Agent built a new state-shift log in ${paths.logFolder} and could not open it.`,
      );
    }
    replaceLog(paths, now, found.kind === 'move' ? found.reason : undefined, platform);
  }
}
