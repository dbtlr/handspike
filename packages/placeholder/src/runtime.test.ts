import { Database } from 'bun:sqlite';

import { expect, test } from 'vite-plus/test';

// Guards ADR-0030: a test script that drops `bun --bun` runs Vitest on Node, where `bun:` modules fail to load.
test('tests run on the Bun runtime, where bun:sqlite opens a database', () => {
  const db = new Database(':memory:');
  expect(db.query('select 1 as one').get()).toEqual({ one: 1 });
  db.close();
});
