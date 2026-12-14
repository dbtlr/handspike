import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { authorizationHeader, credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { inventorySequenceHeader } from '@handspike/api/inventory.js';
import { versionHeader } from '@handspike/api/version.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { inventoryRecorder } from '../database/inventory.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { serveLocallyForTest } from '../local/fixture.js';

// `handspike-hub node inventory`: without --refresh it reads the database; with it, the Hub serving
// the database asks the Agent, a fake one on the loopback, and answers once the Agent has.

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

test('node inventory names an empty record, reads a dated offline inventory and refuses to refresh without an address', async () => {
  const agent = credentialHash(pairForTest(database, node, now).agentCredential);
  serveLocallyForTest(path);
  expect(await run()).toMatchObject({ code: 69, stderr: expect.stringContaining('no inventory') });
  inventoryRecorder(database, () => now)(agent, { inventory, sequence: 1 });
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining('no address'),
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
  const calls: Pick<Request, 'url' | 'method' | 'headers'>[] = [];
  const server = Bun.serve({
    fetch: (request) => {
      calls.push({
        headers: new Headers(request.headers),
        method: request.method,
        url: request.url,
      });
      if (calls.length === 1) {
        record(agent, { inventory, sequence: 2 });
      }
      return new Response(null, { headers: { [inventorySequenceHeader]: '2' }, status: 204 });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  const agent = credentialHash(pairForTest(database, node, now, server.url.origin).agentCredential);
  const record = inventoryRecorder(database, () => now);
  const served = serveLocallyForTest(path);
  record(agent, { inventory, sequence: 1 });
  try {
    expect((await run()).code).toBe(0);
    expect(calls).toHaveLength(0);
    const first = await run('--refresh');
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ inventory, sequence: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${server.url.origin}/api/v1/inventory`);
    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.headers.get(versionHeader)).toBe(`hub/${Package.version}`);
    expect(calls[0]?.headers.get('authorization')).toBe(
      authorizationHeader(hubCredentials(database).get(node) ?? ''),
    );
    expect(await run('--refresh')).toMatchObject({ code: 69, stdout: '' });
  } finally {
    await server.stop(true);
  }
  expect(await run('--refresh')).toMatchObject({
    code: 69,
    stderr: expect.stringContaining('did not answer'),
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
  const calls: string[] = [];
  const server = Bun.serve({
    fetch: (request) => {
      calls.push(request.url);
      return new Response(null, { status: 503 });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    pairForTest(database, node, now, server.url.origin);
    serveLocallyForTest(path, { version: '0.0.1' });
    expect(await run('--refresh')).toMatchObject({
      code: 69,
      stderr: expect.stringContaining("restart the Hub's service"),
      stdout: '',
    });
    expect(calls).toEqual([]);
  } finally {
    await server.stop(true);
  }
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
