import type { LogIdentity } from '@handspike/api/identity.js';

import type { AgentStatePaths } from './folder.js';

// The Agent's local state-shift log (ADR-0003): an append-only record of every change to its
// Node's state, which the Agent replays to the Hub when it reports. Reporting it, and pruning what
// the Hub has recorded, are the report protocol's work; this store records and reads.
//
// The log lives in `agent.db`, a SQLite database in write-ahead-log mode with `synchronous = FULL`,
// so an entry `append` returned has reached the disk and survives a power loss. Every time is an
// ISO 8601 instant in UTC with milliseconds, the form `Date.prototype.toISOString` writes, and the
// store refuses any other, as the Hub's stores do.

/**
 * A value JSON can carry exactly. The Hub's stores define the same type; it moves to
 * `@handspike/api` with the canonical JSON writer, beside the report schemas that carry entries.
 */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** One change to the Node's state, as the Agent records it. */
export type LogEntryInput = {
  /** When the Agent recorded the change. */
  readonly occurredAt: string;
  /** What kind of change it is, such as an operation's status or an observed difference. */
  readonly kind: string;
  readonly payload: JsonValue;
};

/** A recorded entry, with the sequence the log gave it. */
export type LogEntry = LogEntryInput & {
  /** The entry's number in its log: a safe integer from 1, never handed out twice. */
  readonly sequence: number;
};

/**
 * Why the log was created from scratch. A log that was there and readable keeps the origin it was
 * created with; this one is recorded once, with the log identity.
 */
export type LogOrigin =
  | { readonly kind: 'first-start' }
  | {
      /** A later version of the Agent had migrated the log past what this one knows. */
      readonly kind: 'moved-aside-newer';
      /** The folder the old log was moved to. */
      readonly movedAside: string;
      /** The old log's `user_version`. */
      readonly found: number;
    }
  | {
      /** SQLite reported the file is not a database, or is corrupt. */
      readonly kind: 'moved-aside-unreadable';
      readonly movedAside: string;
      /** SQLite's error code, such as `SQLITE_NOTADB` or `SQLITE_CORRUPT`. */
      readonly cause: string;
    };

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
   * Appends an entry under the next sequence and returns it once its commit has reached the disk.
   * Throws `RangeError` for a time not in `toISOString` form, and `TypeError` for a payload JSON
   * cannot carry exactly, writing nothing for either.
   */
  readonly append: (entry: LogEntryInput) => LogEntry;
  /**
   * The entries after `sequence`, in sequence order, at most `limit` of them. `readSince(0, n)`
   * reads from the first entry the log still holds.
   */
  readonly readSince: (sequence: number, limit: number) => readonly LogEntry[];
  /**
   * Why the log cannot serve, in one sentence, or `undefined` when it is open and at the latest
   * migration. Health answers 503 with the sentence.
   */
  readonly readiness: () => string | undefined;
  readonly close: () => void;
};

/** What `openLocalLog` needs. */
export type OpenLocalLogOptions = {
  readonly paths: AgentStatePaths;
  /** The instant of the open, in `toISOString` form, for a new log's `createdAt` and a move's folder. */
  readonly now: string;
};

/**
 * Opens the state-shift log at `paths.log`, making the state folder when it is missing, and brings
 * it to the latest migration, backing it up first when it must change.
 *
 * - No log there: creates one with a new random log identity and origin `first-start`.
 * - A log at a later version than `latestMigration`: moves it, with its `-wal` and `-shm` files, into
 *   a new folder under `paths.movedAside`, and creates a new log with a new identity and origin
 *   `moved-aside-newer` (ADR-0040).
 * - A file SQLite reports as not a database or corrupt, `SQLITE_NOTADB` or `SQLITE_CORRUPT`: moves it
 *   aside the same way, origin `moved-aside-unreadable`.
 * - Any other failure, such as a permission refused, a lock held past the busy timeout, or a full
 *   disk, throws and moves nothing, since the log may be whole.
 *
 * The credential store is never moved: only the log's own files are.
 */
export function openLocalLog(_options: OpenLocalLogOptions): LocalLog {
  throw new Error('not implemented');
}
