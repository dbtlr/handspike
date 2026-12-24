import { testTimeoutMs } from '@handspike/testing/timeout.js';
import { expect, test } from 'vite-plus/test';

// A test script without `bun --bun` runs Vitest on Node.js, and this test fails there.
test('tests run on the Bun runtime', () => {
  expect(process.versions.bun).toBeDefined();
});

// A package without a `vite.config.ts` that sets the shared bound gets Vitest's default, and this
// test fails there.
test('a test gets the time limit that every package shares', ({ task }) => {
  expect(task.timeout).toBe(testTimeoutMs);
});
