import { authorizationHeader, newCredential } from '@handspike/api/credential.js';
import { inventorySequenceHeader, publicationSchema } from '@handspike/api/inventory.js';
import { versionHeader } from '@handspike/api/version.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { agentStatePaths } from '../state/folder.js';
import { inventoryPublisher } from './inventory.js';

const credential = newCredential('agent');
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

function settings() {
  return {
    credential,
    hubOrigin: 'http://hub.example.com',
    path: agentStatePaths(makeScratchDirectory('agent-inventory')).inventorySequence,
    platform: 'linux' as const,
    signal: new AbortController().signal,
    version: '0.5.2',
    warn: (message: string) => {
      throw new Error(message);
    },
  };
}

test('a request during inspection waits for one more inspection with the latest scope and reserves its sequence across restarts', async () => {
  const start = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const sent: number[] = [];
  let scope = 'git';
  const observed: string[] = [];
  const options = {
    ...settings(),
    fetch: async (url: string, init: RequestInit) => {
      expect(url).toBe('http://hub.example.com/api/v1/inventory');
      expect(init).toMatchObject({ method: 'POST', redirect: 'manual' });
      const headers = new Headers(init.headers);
      expect(headers.get('authorization')).toBe(authorizationHeader(credential));
      expect(headers.get(versionHeader)).toBe('agent/0.5.2');
      sent.push(publicationSchema.parse(await new Response(init.body).json()).sequence);
      return new Response(null, { status: 204 });
    },
    inspect: async () => {
      observed.push(scope);
      start.resolve();
      await finish.promise;
      return inventory;
    },
  };
  const publisher = inventoryPublisher(options);
  const first = publisher.refresh();
  await start.promise;
  scope = 'program:example';
  const second = publisher.refresh();
  const third = publisher.refresh();
  expect(observed).toEqual(['git']);
  finish.resolve();
  expect(await Promise.all([first, second, third])).toEqual([1, 2, 2]);
  expect(observed).toEqual(['git', 'program:example']);
  expect(await inventoryPublisher(options).refresh()).toBe(3);
  expect(sent).toEqual([1, 2, 3]);
});

test('a lost sequence file triggers a fresh inspection beyond the last publication the Hub recorded', async () => {
  const sent: string[] = [];
  let count = 0;
  const publisher = inventoryPublisher({
    ...settings(),
    fetch: async (_url, init) => {
      const value = publicationSchema.parse(await new Response(init.body).json());
      sent.push(value.inventory?.release ?? 'failed');
      return value.sequence <= 91
        ? new Response(null, { headers: { [inventorySequenceHeader]: '91' }, status: 409 })
        : new Response(null, { status: 204 });
    },
    inspect: async () => ({ ...inventory, release: String(++count) }),
  });
  expect(await publisher.refresh()).toBe(92);
  expect(sent).toEqual(['1', '2']);
});

test('a failed or oversized inspection publishes only a failure marker and allows the next inspection', async () => {
  const warnings: string[] = [];
  const sent: unknown[] = [];
  let attempt = 0;
  const publisher = inventoryPublisher({
    ...settings(),
    fetch: async (_url, init) => {
      sent.push(await new Response(init.body).json());
      return new Response(null, { status: 204 });
    },
    inspect: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('private diagnostic');
      }
      return attempt === 2 ? { ...inventory, issues: ['x'.repeat(16 * 1024 * 1024)] } : inventory;
    },
    warn: (message) => {
      warnings.push(message);
    },
  });
  expect(await publisher.refresh()).toBeUndefined();
  expect(await publisher.refresh()).toBeUndefined();
  expect(await publisher.refresh()).toBe(3);
  expect(sent).toEqual([
    { inventory: null, sequence: 1 },
    { inventory: null, sequence: 2 },
    { inventory, sequence: 3 },
  ]);
  expect(warnings).toHaveLength(2);
  expect(warnings.join(' ')).not.toContain('private diagnostic');
});
