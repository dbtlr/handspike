import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

const scratchRoot = join(import.meta.dirname, '..', '.scratch');

/**
 * For tests only: makes a new folder for a test's files under `packages/service/.scratch/`, which
 * is gitignored, whichever package's test calls it. The test removes it when it ends.
 */
export function makeScratchDirectory(): string {
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, 'db-'));
}
