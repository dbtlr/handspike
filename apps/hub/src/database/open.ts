import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';

import { EX_CONFIG, FatalError } from '@loomcli/core';

import { latestMigration, migrate, userVersion } from './migrations.js';

// Opening the Hub's database: the folder, the connection's settings, the backup, and the
// migrations, in that order.

/** How long, in milliseconds, a statement waits for another connection's lock. */
const busyTimeout = 5000;

/** The database holds a later version than this Hub knows, so an older Hub has been put back. */
export class DatabaseNewerError extends FatalError {
  static override readonly code = 'database-newer';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, found: number, known: number, backup: string | undefined) {
    const way = backup
      ? `Run the version of the Hub that wrote it, or restore the backup ${backup}, which holds the database as the last Hub that migrated it found it.`
      : 'Run the version of the Hub that wrote it.';
    super(
      `The database ${path} is at version ${found}, newer than version ${known}, the newest this Hub knows. ${way}`,
    );
    this.name = 'DatabaseNewerError';
  }
}

// The newest `<database>.pre-<n>` file beside the database, by its number.
function newestBackup(path: string): string | undefined {
  const prefix = `${basename(path)}.pre-`;
  const numbers = readdirSync(dirname(path))
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => Number(name.slice(prefix.length)));
  return numbers.length === 0 ? undefined : `${path}.pre-${Math.max(...numbers)}`;
}

/**
 * Opens the Hub's database at `path`, making its folder, and brings it to the latest migration,
 * backing it up first when it must change. Throws `DatabaseNewerError` when a later Hub has
 * migrated it past what this one knows.
 */
export function openDatabase(path: string): Database {
  // The database holds what every Node reported, so only the Hub's own account may read it.
  // SQLite gives the write-ahead log files the database file's mode. A folder made here is the
  // owner's alone; a folder that already exists, such as one an operator named, keeps its mode.
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  closeSync(openSync(path, 'a', 0o600));
  chmodSync(path, 0o600);
  const database = new Database(path, { create: true, strict: true });
  try {
    database.run('PRAGMA journal_mode = WAL');
    database.run(`PRAGMA busy_timeout = ${busyTimeout}`);
    const found = userVersion(database);
    if (found > latestMigration) {
      throw new DatabaseNewerError(path, found, latestMigration, newestBackup(path));
    }
    migrate(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Why the database cannot serve, in one sentence, or `undefined` when it is open and at the
 * latest migration. Health answers 503 with the sentence.
 */
export function databaseReadiness(database: Database | undefined): string | undefined {
  if (database === undefined) {
    return 'The Hub has no database open.';
  }
  try {
    const found = userVersion(database);
    return found === latestMigration
      ? undefined
      : `The database is at migration ${found}, not the latest, ${latestMigration}.`;
  } catch {
    return 'The database is not open or cannot be read.';
  }
}
