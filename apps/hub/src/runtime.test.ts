import { Database } from 'bun:sqlite';

import { expect, test } from 'vite-plus/test';

// Guards ADR-0030: a test script without `bun --bun` runs Vitest on Node.js, and this test fails there.
test('tests run on the Bun runtime', () => {
  expect(process.versions.bun).toBeDefined();
});

// Guards ADR-0030's upgrade risk: a vite-plus or Vitest release that stops resolving `bun:` modules fails here.
test('bun: modules load, so bun:sqlite opens a database', () => {
  const db = new Database(':memory:');
  expect(db.query('select 1 as one').get()).toEqual({ one: 1 });
  db.close();
});
