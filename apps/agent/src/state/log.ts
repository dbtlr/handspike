import type { LogIdentity } from '@handspike/api/identity.js';

import type { AgentStatePaths } from './folder.js';

// The Agent's local state-shift log (ADR-0003): an append-only record of every change to its
// Node's state, which the Agent replays to the Hub when it reports. Reporting it, and pruning what
// the Hub has recorded, are the report protocol's work; this store records and reads.
//
// The log lives in its own folder, `log/`: the database `agent.db` and SQLite's `-wal`, `-shm`, and
// `-journal` files beside it. The folder is the unit that moves, so the database and its sidecars
// always move together.
//
// Every connection sets `journal_mode = WAL`, `synchronous = FULL`, `fullfsync = ON`, and
// `checkpoint_fullfsync = ON`, so an entry `append` returned has reached the disk and survives a
// power loss; the two `fullfsync` settings make SQLite flush the drive's cache on macOS, where a
// plain `fsync` does not, and do nothing elsewhere. Every time is an ISO 8601 instant in UTC with
// milliseconds, the form `Date.prototype.toISOString` writes, and the store refuses any other, as
// the Hub's stores do.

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
 * Why the log was created from scratch, recorded once with the log identity. The Agent reports it
 * with the identity, so the Hub can record the gap in the Node's history (ADR-0040).
 */
export type LogOrigin =
  | { readonly kind: 'first-start' }
  | {
      /** A later version of the Agent had migrated the log past what this one knows. */
      readonly kind: 'moved-aside-newer';
      /** The folder under `moved-aside/` the old log went to. */
      readonly movedAside: string;
      /** The old log's `user_version`. */
      readonly found: number;
    }
  | {
      /** SQLite found the log is not a database, or is corrupt. */
      readonly kind: 'moved-aside-unreadable';
      readonly movedAside: string;
      /** SQLite's error code, such as `SQLITE_NOTADB` or `SQLITE_CORRUPT_INDEX`. */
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
  /**
   * Why the log cannot serve, in one sentence, or `undefined` when it is open, at the latest
   * migration, and not marked corrupt. Health answers 503 with the sentence.
   */
  readonly readiness: () => string | undefined;
  readonly close: () => void;
};

/**
 * Whether a SQLite error is corruption: its primary result code, the low eight bits of its extended
 * code (`errno & 0xff` on Bun's `SQLiteError`), is `SQLITE_CORRUPT` (11) or `SQLITE_NOTADB` (26), so
 * every extended form, such as `SQLITE_CORRUPT_INDEX`, counts. Any other error is not, and moves
 * nothing.
 */
export function isCorruption(_error: unknown): boolean {
  throw new Error('not implemented');
}

/** What `openLocalLog` needs. */
export type OpenLocalLogOptions = {
  readonly paths: AgentStatePaths;
  /** The instant of the open, in `toISOString` form, for a new log's `createdAt`. */
  readonly now: string;
};

/**
 * Opens the state-shift log, under the state folder's lock, and returns it ready to append. A log
 * this version cannot read is moved aside and a new one created, with a new random log identity,
 * crash-safely: at every instant, either the old `log/` is whole and in place, or the moved copy is
 * whole in `moved-aside/` and a complete new log naming it waits in `log.next/` or is in place.
 *
 * Recovery first, from what a crash may have left:
 *
 * - `log/` and `log.next/` both there: the swap never began; remove `log.next/`.
 * - `log/` missing and `log.next/` there: if `log.next/agent.db` holds its `log_identity` row, the
 *   swap stopped after the old log moved; rename `log.next/` to `log/`. Otherwise it was never
 *   finished; remove it.
 * - Empty folders under `moved-aside/`, made for a swap that never moved anything, are removed.
 *
 * Then the live log:
 *
 * - No `log/`: build a new log with origin `first-start`, as below.
 * - `log/` holds a `corrupt` marker (see below), or opening or reading its `user_version` fails with
 *   an error `isCorruption` accepts: move it aside with origin `moved-aside-unreadable`, its `cause`
 *   the marker's or the error's code.
 * - `user_version` above `latestMigration`: run `PRAGMA wal_checkpoint(TRUNCATE)` on it, so the
 *   moved copy is one file, close it, and move it aside with origin `moved-aside-newer`. A
 *   checkpoint that fails leaves the `-wal` file to move with the database, in the same folder.
 * - Any other failure, such as a permission refused, a lock held past the busy timeout, or a full
 *   disk, throws and moves nothing, since the log may be whole.
 * - Otherwise: set the `-wal`, `-shm`, and `-journal` files that exist to mode 0600, as the Hub's
 *   `openDatabase` does, migrate, and open.
 *
 * Moving aside and building a new log, in this order, each rename followed by an `fsync` of the
 * folder it changed:
 *
 * 1. Name the destination by an exclusive `mkdir` of `moved-aside/<instant>` with mode 0700, the
 *    instant in `toISOString` form with `:` replaced by `-`, adding `-2`, `-3`, and on while the name
 *    is taken. The clock only names the folder; nothing relies on it moving forward.
 * 2. Build the new log in `log.next/` (mode 0700): create `agent.db`, apply every migration, and
 *    insert its `log_identity` row with the origin naming that folder, all committed before step 3.
 * 3. Rename `log/` onto the empty destination folder, moving the database and every sidecar at once.
 * 4. Rename `log.next/` to `log/`.
 *
 * A first start runs steps 2 and 4 alone. The credential store and the update record are never
 * moved: only `log/` is.
 *
 * After open, corruption found by `append` or `readSince` writes a `corrupt` marker file into
 * `log/`, holding the error's code, and makes `readiness` answer; the next start moves the log aside.
 */
export function openLocalLog(_options: OpenLocalLogOptions): LocalLog {
  throw new Error('not implemented');
}
