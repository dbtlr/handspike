import type { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';

import { openDatabase } from './open.js';

/** A Hub database in a scratch folder of its own, for a test. */
export type ScratchDatabase = {
  readonly database: Database;
  /** Closes the database and removes its folder. */
  readonly remove: () => void;
};

/**
 * For tests only: opens a new Hub database, migrated, as `hub.db` in a new scratch folder from
 * `makeScratchDirectory`, so a test outside the database code works on a real SQLite file.
 */
export function openScratchDatabase(): ScratchDatabase {
  const directory = makeScratchDirectory();
  const database = openDatabase(join(directory, 'hub.db'));
  return {
    database,
    remove: () => {
      database.close();
      rmSync(directory, { recursive: true });
    },
  };
}
