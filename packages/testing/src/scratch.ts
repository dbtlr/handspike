import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { onTestFinished } from 'vite-plus/test';

/**
 * The one folder that holds every test's scratch folders: `.scratch/tests/` at the root of the
 * checkout, which git ignores. A run that stops before its tests finish leaves its folders here,
 * and `rm -r .scratch/tests` removes them all.
 */
export const scratchRoot = resolve(import.meta.dirname, '../../../.scratch/tests');

/**
 * Makes a new, empty folder for the running test's files under {@link scratchRoot}, named
 * `<prefix>-` and a random suffix, and removes it with everything in it when the test finishes,
 * whether it passed or failed. Call it inside a test or a `beforeEach`; anywhere else it throws
 * before it makes anything, because no test would remove the folder. It is not for concurrent
 * tests: the removal belongs to whichever test Vitest holds as current when it is called.
 */
export function makeScratchDirectory(prefix: string): string {
  // Registered first, so that outside a test it throws before the folder exists.
  const made: string[] = [];
  onTestFinished(() => {
    for (const directory of made) {
      rmSync(directory, { force: true, recursive: true });
    }
  });
  mkdirSync(scratchRoot, { recursive: true });
  const directory = mkdtempSync(join(scratchRoot, `${prefix}-`));
  made.push(directory);
  return directory;
}

/** The names of the files directly in `folder`, without its folders. */
export const filesIn = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
