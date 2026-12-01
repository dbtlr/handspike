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
      /** The log is not a database, is corrupt, or holds no log identity. */
      readonly kind: 'moved-aside-unreadable';
      readonly movedAside: string;
      /**
       * Why: SQLite's primary result code, `SQLITE_NOTADB` or `SQLITE_CORRUPT`, or `no-log-identity`
       * for a log with no identity row. Bun gives only the primary code, never an extended one such
       * as `SQLITE_CORRUPT_INDEX`.
       */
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
 * Whether a SQLite error is corruption: its primary result code, the low eight bits of `errno` on
 * Bun's `SQLiteError`, is `SQLITE_CORRUPT` (11) or `SQLITE_NOTADB` (26). Bun reports the primary
 * code alone, but masking keeps an extended code, should one arrive, in its class. Any other error
 * is not, and moves nothing.
 */
export function isCorruption(_error: unknown): boolean {
  throw new Error('not implemented');
}

/** What `openLocalLog` needs. */
export type OpenLocalLogOptions = {
  readonly paths: AgentStatePaths;
  /** The instant of the open, in `toISOString` form, for a new log's `createdAt`. */
  readonly now: string;
  /** The platform, which picks how `syncFolder` flushes. */
  readonly platform: NodeJS.Platform;
};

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
 * - Empty folders under `moved-aside/`, made for a swap that never moved anything, are removed.
 *
 * Then the live log:
 *
 * - No `log/`: build a new log with origin `first-start`, as below.
 * - `log/` holds a `corrupt` marker (see below): move it aside with origin
 *   `moved-aside-unreadable`, its `cause` the marker's code.
 * - Otherwise set the `-wal`, `-shm`, and `-journal` files that exist to mode 0600, as the Hub's
 *   `openDatabase` does, open `agent.db` without creating it, and read `user_version`. A missing
 *   `agent.db` counts as `user_version` 0.
 * - `user_version` above `latestMigration`: run `PRAGMA wal_checkpoint(TRUNCATE)` on it, so the
 *   moved copy is one file, close it, and move it aside with origin `moved-aside-newer`. A
 *   checkpoint that fails leaves the `-wal` file to move with the database, in the same folder.
 * - `user_version` 0, no `log_identity` table, or no row in it: move it aside with origin
 *   `moved-aside-unreadable` and cause `no-log-identity`. The table is looked up in
 *   `sqlite_schema` before its row is read, so a missing table never throws. A log this Agent
 *   builds gets its identity in the transaction that applies its first migration, so a log without
 *   one, such as an empty or missing `agent.db` in `log/`, was never finished.
 * - Otherwise run `PRAGMA quick_check`, read the identity row, and migrate. A `quick_check` that
 *   answers anything but `ok` moves the log aside with cause `SQLITE_CORRUPT`. Reading the identity
 *   alone misses damage in the entries' pages, which `quick_check` finds; its cost grows with the
 *   log, which the report protocol keeps short by pruning what the Hub has recorded.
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
export function openLocalLog(_options: OpenLocalLogOptions): LocalLog {
  throw new Error('not implemented');
}
