import type { Database } from 'bun:sqlite';

import type { Exchange } from '@handspike/api/connection.js';
import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import type { SentCall } from '../runs/scripted-calls.js';
import { inventoryRefresher } from './refresh.js';

// The inventory refresh (ADR-0049, ADR-0054): the `inventory` call over the Node's Agent
// connection, scripted here, and the checks the Hub makes of its database afterwards.

const version = '0.6.0';
const node = nodeIdentitySchema.parse('node-a');
const now = '2026-12-13T13:00:00.000Z';
const inventory: Inventory = {
  account: 'user',
  architecture: 'arm64',
  collectedAt: '2026-12-13T12:00:00.000Z',
  cores: 4,
  cpu: 'arm64',
  disks: [],
  facts: {},
  groups: [],
  issues: [],
  locations: [],
  memoryBytes: 4096,
  platform: 'Linux',
  release: '6',
  software: [],
};

let database: Database;
let record: ReturnType<typeof inventoryRecorder>;
let agent: ReturnType<typeof credentialHash>;
beforeEach(() => {
  database = openDatabase(`${makeScratchDirectory('inventory-refresh')}/hub.db`);
  agent = credentialHash(pairForTest(database, node, now).agentCredential);
  record = inventoryRecorder(database, () => now);
  record(agent, { inventory, sequence: 1 });
});
afterEach(() => {
  database.close();
});

// A refresher over connections whose every call answers what `answer` gives.
function refresher(answer: (call: SentCall) => Exchange, open = true) {
  const calls = scriptedCalls({ answer, open: () => open, version });
  return { calls, refresh: inventoryRefresher(database, calls) };
}

test('a refresh is the inventory call, waiting 105 seconds, and answers the publication it named', async () => {
  const { calls, refresh } = refresher(() => {
    record(agent, { inventory, sequence: 2 });
    return { body: { sequence: 2 }, kind: 'answer', status: 200 };
  });
  expect(await refresh(node)).toMatchObject({
    inventory: { inventory, sequence: 2 },
    outcome: 'refreshed',
  });
  expect(calls.sent).toEqual([
    { body: undefined, closeOnNoAnswer: false, name: 'inventory', node, timeoutMs: 105_000 },
  ]);
});

test('a Node with no connection open for calls is not reached, and the answer names the Agent connection and no address', async () => {
  const { calls, refresh } = refresher(() => ({ body: {}, kind: 'answer', status: 200 }), false);
  const answer = await refresh(node);
  expect(answer).toMatchObject({ outcome: 'unavailable' });
  const detail = answer.outcome === 'unavailable' ? answer.detail : '';
  expect(detail).toContain('Agent connection');
  expect(detail).not.toMatch(/address|http/iu);
  expect(calls.sent).toEqual([]);
});

test.each([
  [
    'an Agent that could not inspect',
    { body: { code: 'inventory_unavailable' }, kind: 'answer', status: 503 },
  ],
  [
    'no answer',
    { kind: 'no-answer', reason: 'The Agent connection closed before the answer came.' },
  ],
  ['an answer with no sequence', { body: {}, kind: 'answer', status: 200 }],
] as const)('a refresh answered with %s is unavailable', async (_what, exchange) => {
  const { refresh } = refresher(() => exchange);
  expect(await refresh(node)).toMatchObject({ outcome: 'unavailable' });
});

test('a sequence the Hub holds no newer publication for is unavailable', async () => {
  const { refresh } = refresher(() => ({ body: { sequence: 2 }, kind: 'answer', status: 200 }));
  expect(await refresh(node)).toMatchObject({ outcome: 'unavailable' });
});

test('a publication recorded under a pairing replaced during the call is unavailable', async () => {
  const { refresh } = refresher(() => {
    record(agent, { inventory, sequence: 2 });
    pairForTest(database, node, now);
    return { body: { sequence: 2 }, kind: 'answer', status: 200 };
  });
  expect(await refresh(node)).toMatchObject({ outcome: 'unavailable' });
});

test('an unpaired Node is asked nothing', async () => {
  const { calls, refresh } = refresher(() => ({ body: {}, kind: 'answer', status: 200 }));
  expect(await refresh(nodeIdentitySchema.parse('node-z'))).toMatchObject({
    detail: expect.stringContaining('Pair'),
    outcome: 'unavailable',
  });
  expect(calls.sent).toEqual([]);
});
