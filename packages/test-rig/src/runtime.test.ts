import { expect, test } from 'vite-plus/test';

// Guards ADR-0030: a test script without `bun --bun` runs Vitest on Node.js, and this test fails there.
test('tests run on the Bun runtime', () => {
  expect(process.versions.bun).toBeDefined();
});
