import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { openDatabase } from './open.js';
import { sshRoutes } from './ssh-routes.js';

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
const at = '2026-12-02T12:00:00.000Z';

test('a route is recorded once, kept when recorded again the same, and refused when it differs', () => {
  const routes = sshRoutes(openDatabase(join(makeScratchDirectory('ssh-routes-'), 'hub.db')));
  expect(routes.get(nodeA)).toBeUndefined();
  const route = { account: 'handspike', address: '192.0.2.10', port: 22 };
  routes.record(nodeA, route, at);
  routes.record(nodeA, route, '2026-12-02T12:00:01.000Z');
  expect(routes.get(nodeA)).toEqual({ ...route, managedAccount: undefined, recordedAt: at });
  expect(() => routes.record(nodeA, { ...route, address: '192.0.2.11' }, at)).toThrow(
    /192\.0\.2\.10:22/u,
  );
  expect(() => routes.record(nodeA, { ...route, port: 2222 }, at)).toThrow();
});

test('a machine’s route belongs to one Node', () => {
  const routes = sshRoutes(openDatabase(join(makeScratchDirectory('ssh-routes-'), 'hub.db')));
  const route = { account: 'handspike', address: '192.0.2.10', port: 22 };
  expect(routes.nodeAt('192.0.2.10', 22)).toBeUndefined();
  routes.record(nodeA, route, at);
  expect(routes.nodeAt('192.0.2.10', 22)).toBe(nodeA);
  expect(routes.nodeAt('192.0.2.10', 2222)).toBeUndefined();
  expect(() => routes.record(nodeB, route, at)).toThrow();
  routes.record(nodeB, { ...route, port: 2222 }, at);
});

test('the account the Agent runs as is recorded on the route', () => {
  const routes = sshRoutes(openDatabase(join(makeScratchDirectory('ssh-routes-'), 'hub.db')));
  routes.recordManagedAccount(nodeA, 'user');
  expect(routes.get(nodeA)).toBeUndefined();
  routes.record(nodeA, { account: 'handspike', address: '192.0.2.10', port: 22 }, at);
  routes.recordManagedAccount(nodeA, 'user');
  expect(routes.get(nodeA)?.managedAccount).toBe('user');
});
