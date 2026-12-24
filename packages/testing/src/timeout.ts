/**
 * How long a test may run before Vitest fails it, unless it sets its own bound. Vitest's default of
 * 5 seconds fails correct tests that work on real files and child processes when the machine is
 * busy. Each package's `vite.config.ts` sets this value, because a package's `test` script does not
 * read the `vite.config.ts` at the root of the repository.
 */
export const testTimeoutMs = 30_000;
