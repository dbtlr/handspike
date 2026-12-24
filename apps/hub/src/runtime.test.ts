import { Database } from 'bun:sqlite';

import { testTimeoutMs } from '@handspike/testing/timeout.js';
import { expect, test } from 'vite-plus/test';

// A test script without `bun --bun` runs Vitest on Node.js, and this test fails there.
test('tests run on the Bun runtime', () => {
  expect(process.versions.bun).toBeDefined();
});

// A vite-plus or Vitest release that stops resolving `bun:` modules fails here.
test('bun: modules load, so bun:sqlite opens a database', () => {
  const db = new Database(':memory:');
  expect(db.query('select 1 as one').get()).toEqual({ one: 1 });
  db.close();
});

// A package without a `vite.config.ts` that sets the shared bound gets Vitest's default, and this
// test fails there.
test('a test gets the time limit that every package shares', ({ task }) => {
  expect(task.timeout).toBe(testTimeoutMs);
});
