import { expect, test } from 'vite-plus/test';

// A test script without `bun --bun` runs Vitest on Node.js, and this test fails there.
test('tests run on the Bun runtime', () => {
  expect(process.versions.bun).toBeDefined();
});
