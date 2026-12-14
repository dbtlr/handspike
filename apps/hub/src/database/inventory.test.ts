import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from './credentials.js';
import { inventoryRecorder, readInventory } from './inventory.js';
import { openDatabase } from './open.js';
import { pairForTest } from './pairing-fixture.js';

const node = nodeIdentitySchema.parse('node-a');
const first = '2026-12-13T12:00:00.000Z';
const earlier = '2026-12-12T10:00:00.000Z';
const inventory: Inventory = {
  account: 'user',
  architecture: 'arm64',
  collectedAt: first,
  cores: 4,
  cpu: 'arm64',
  disks: [],
  facts: { git: { status: 'no' } },
  groups: [],
  issues: [],
  locations: [],
  memoryBytes: 4096,
  platform: 'Linux',
  release: '6',
  software: [],
};
let database: Database;
beforeEach(() => {
  // Pairing raises the trust count in a file beside the database, so the database is a file too.
  database = openDatabase(join(makeScratchDirectory('hub-inventory'), 'hub.db'));
});
afterEach(() => {
  database.close();
});

test('a later inspection wins even when both clocks move backwards, retaining the last dated answer to an inconclusive check', () => {
  const agent = credentialHash(pairForTest(database, node, first).agentCredential);
  let now = first;
  const record = inventoryRecorder(database, () => now);
  record(agent, { inventory, sequence: 1 });
  now = earlier;
  const unknown: Inventory = {
    ...inventory,
    collectedAt: earlier,
    facts: { git: { reason: 'Timed out.', status: 'unknown' } },
  };
  record(agent, { inventory: unknown, sequence: 3 });
  record(agent, { inventory: unknown, sequence: 4 });
  expect(record(agent, { inventory, sequence: 2 })).toEqual({ outcome: 'stale', sequence: 4 });
  expect(readInventory(database, node)).toEqual({
    inventory: unknown,
    lastKnown: { git: { collectedAt: first, status: 'no' } },
    receivedAt: earlier,
    sequence: 4,
  });
});

test('pairing again clears the old inventory and refuses a late upload even in the same millisecond', () => {
  const credentials = nodeCredentials(database);
  const record = inventoryRecorder(database, () => first);
  const old = credentialHash(pairForTest(database, node, first).agentCredential);
  record(old, { inventory, sequence: 15 });
  const current = credentialHash(pairForTest(database, node, first).agentCredential);
  expect(readInventory(database, node)).toBeUndefined();
  expect(record(old, { inventory, sequence: 16 })).toEqual({ outcome: 'unpaired' });
  expect(record(current, { inventory, sequence: 1 })).toEqual({ outcome: 'recorded' });
  credentials.revoke(node, first);
  expect(readInventory(database, node)).toBeUndefined();
  expect(record(current, { inventory, sequence: 2 })).toEqual({ outcome: 'unpaired' });
});

test('a failed inspection advances the sequence but leaves the last inventory dated and marked until recovery', () => {
  const agent = credentialHash(pairForTest(database, node, first).agentCredential);
  let now = earlier;
  const record = inventoryRecorder(database, () => now);
  record(agent, { inventory: null, sequence: 2 });
  expect(readInventory(database, node)).toBeUndefined();
  expect(record(agent, { inventory, sequence: 1 })).toEqual({ outcome: 'stale', sequence: 2 });
  record(agent, { inventory, sequence: 3 });
  now = first;
  record(agent, { inventory: null, sequence: 4 });
  expect(readInventory(database, node)).toEqual({
    failedAt: first,
    inventory,
    lastKnown: {},
    receivedAt: earlier,
    sequence: 4,
  });
  record(agent, { inventory, sequence: 5 });
  expect(readInventory(database, node)).toEqual({
    inventory,
    lastKnown: {},
    receivedAt: first,
    sequence: 5,
  });
});
