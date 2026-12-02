import { Database, SQLiteError } from 'bun:sqlite';
import { chmodSync, closeSync, openSync } from 'node:fs';

/** An exclusive lock, held until `release` or the process's end. */
export type ExclusiveLock = { readonly release: () => void };

/**
 * Takes the exclusive lock on `file`, at once or not at all: undefined when another connection,
 * in this process or another, holds it. The file is created with mode 0600 when missing.
 *
 * The lock is SQLite's: the file is a SQLite database opened with `PRAGMA busy_timeout = 0` and
 * `PRAGMA locking_mode = EXCLUSIVE`, then `BEGIN EXCLUSIVE; COMMIT`, which takes the exclusive lock
 * whether the file is new or already a database, and SQLite holds it until the connection closes.
 * A write that changes nothing, such as `BEGIN; COMMIT`, takes no lock. SQLite's locks are the
 * operating system's advisory file locks, so the kernel releases one when its process dies,
 * however it dies. Nothing else should open the file. Bun has no `flock`.
 *
 * The file is opened outside SQLite only to create it: closing any other descriptor of a file
 * drops every POSIX lock this process holds on it, as on Linux, which would free a lock held here.
 *
 * The connection stays reachable until `release`: the module keeps it in a module-level set, so
 * garbage collection never closes it and drops the lock.
 */
export function takeExclusiveLock(file: string): ExclusiveLock | undefined {
  createOwned(file);
  chmodSync(file, 0o600);
  const connection = new Database(file, { create: true });
  try {
    connection.run('PRAGMA busy_timeout = 0');
    connection.run('PRAGMA locking_mode = EXCLUSIVE');
    connection.run('BEGIN EXCLUSIVE');
    connection.run('COMMIT');
  } catch (error) {
    connection.close();
    if (error instanceof SQLiteError && error.code === 'SQLITE_BUSY') {
      return undefined;
    }
    throw error;
  }
  heldLocks.add(connection);
  return {
    release: () => {
      if (heldLocks.delete(connection)) {
        connection.close();
      }
    },
  };
}

// Creates `file` with mode 0600 when it does not exist, leaving an existing one unopened.
function createOwned(file: string): void {
  try {
    closeSync(openSync(file, 'wx', 0o600));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
  }
}

// The connections that hold a lock, kept reachable until released.
const heldLocks = new Set<Database>();
