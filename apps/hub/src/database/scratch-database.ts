import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';

import { openDatabase } from './open.js';

/** A Hub database in a scratch folder of its own, for a test. */
export type ScratchDatabase = {
  /** Closes the database; the test framework removes its folder when the test ends. */
  readonly close: () => void;
  readonly database: Database;
};

/**
 * For tests only: opens a new Hub database, migrated, as `hub.db` in a new scratch folder from
 * `makeScratchDirectory`, so a test outside the database code works on a real SQLite file.
 */
export function openScratchDatabase(): ScratchDatabase {
  const directory = makeScratchDirectory('hub-database');
  const database = openDatabase(join(directory, 'hub.db'));
  return {
    close: () => {
      database.close();
    },
    database,
  };
}
