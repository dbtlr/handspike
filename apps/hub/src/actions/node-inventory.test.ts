import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { serveLocallyForTest } from '../local/fixture.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import type { SentCall } from '../runs/scripted-calls.js';

// `handspike-hub node inventory`: without --refresh it reads the database; with it, the Hub serving
// the database makes the inventory call over the Node's Agent connection, scripted here, and
// answers once the Agent has.

const node = nodeIdentitySchema.parse('node-a');
const now = '2026-12-13T13:00:00.000Z';
const inventory: Inventory = {
  account: 'user',
  architecture: 'arm64',
  collectedAt: '2026-12-13T12:00:00.000Z',
  cores: 4,
  cpu: 'arm64',
  disks: [],
  facts: { git: { status: 'yes' } },
  groups: [],
  issues: [],
  locations: [],
  memoryBytes: 4096,
  platform: 'Linux',
  release: '6',
  software: [],
};

let path: string;
let database: Database;
beforeEach(() => {
  path = join(makeScratchDirectory('node-inventory'), 'hub.db');
  database = openDatabase(path);
});
afterEach(() => {
  database.close();
});

async function run(...flags: string[]) {
  const mock = mockProcess({ argv: ['node', 'inventory', 'node-a', '--database', path, ...flags] });
  const code = await hub.run({ process: mock });
  return { code, stderr: mock.stderr.text, stdout: mock.stdout.text };
}

test('node inventory names an empty record, reads a dated offline inventory and refuses to refresh a Node with no Agent connection', async () => {
  const agent = credentialHash(pairForTest(database, node, now).agentCredential);
  serveLocallyForTest(path);
  expect(await run()).toMatchObject({ code: 69, stderr: expect.stringContaining('no inventory') });
  inventoryRecorder(database, () => now)(agent, { inventory, sequence: 1 });
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining('Agent connection'),
    stdout: '',
  });
  const result = await run();
  expect(result.code, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    inventory,
    lastKnown: {},
    receivedAt: now,
    sequence: 1,
  });
});

test('refresh returns only a publication recorded for this pairing after the request', async () => {
  const calls: SentCall[] = [];
  let open = true;
  const agentCalls = scriptedCalls({
    answer: (call) => {
      calls.push(call);
      if (calls.length === 1) {
        record(agent, { inventory, sequence: 2 });
      }
      return { body: { sequence: 2 }, kind: 'answer', status: 200 };
    },
    open: () => open,
    version: '0.0.0',
  });
  const agent = credentialHash(pairForTest(database, node, now).agentCredential);
  const record = inventoryRecorder(database, () => now);
  const served = serveLocallyForTest(path, { calls: agentCalls });
  record(agent, { inventory, sequence: 1 });
  expect((await run()).code).toBe(0);
  expect(calls).toHaveLength(0);
  const first = await run('--refresh');
  expect(first.code, first.stderr).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ inventory, sequence: 2 });
  expect(calls.map(({ name, node: called }) => ({ called, name }))).toEqual([
    { called: node, name: 'inventory' },
  ]);
  expect(await run('--refresh')).toMatchObject({ code: 69, stdout: '' });
  // The Agent's connection closes: the refresh says the Agent connection is not open for calls.
  open = false;
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining('Agent connection'),
    stdout: '',
  });
  expect(JSON.parse((await run()).stdout)).toMatchObject({ inventory, sequence: 2 });
  // Without a serving Hub, a refresh fails saying to start serve, and a read still answers.
  await served.stop();
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining('handspike-hub serve'),
    stdout: '',
  });
  expect(JSON.parse((await run()).stdout)).toMatchObject({ inventory, sequence: 2 });
});

test('a serving Hub of another version refuses a refresh, saying to restart the Hub’s service', async () => {
  const agentCalls = scriptedCalls({
    answer: () => ({ body: { code: 'inventory_unavailable' }, kind: 'answer', status: 503 }),
    version: '0.0.1',
  });
  pairForTest(database, node, now);
  serveLocallyForTest(path, { calls: agentCalls, version: '0.0.1' });
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining("restart the Hub's service"),
    stdout: '',
  });
  expect(agentCalls.sent).toEqual([]);
});

test('an offline read reports when the first inspection failed and clears that notice on success', async () => {
  const agent = credentialHash(pairForTest(database, node, now).agentCredential);
  const publish = inventoryRecorder(database, () => now);
  publish(agent, { inventory: null, sequence: 1 });
  const failed = await run();
  expect(failed.code).toBe(69);
  expect(failed.stdout).toBe('');
  expect(failed.stderr).toContain('inspection failed');
  expect(failed.stderr).toContain(now);
  publish(agent, { inventory, sequence: 2 });
  const recovered = await run();
  expect(recovered.code).toBe(0);
  expect(JSON.parse(recovered.stdout)).toEqual({
    inventory,
    lastKnown: {},
    receivedAt: now,
    sequence: 2,
  });
});
