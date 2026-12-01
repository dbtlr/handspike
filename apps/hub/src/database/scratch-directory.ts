import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

const scratchRoot = join(import.meta.dirname, '..', '..', '.scratch');

/**
 * Makes a new folder under the package's own gitignored `.scratch/` for a test's databases.
 * The test removes it when it ends.
 */
export function makeScratchDirectory(): string {
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, 'db-'));
}
