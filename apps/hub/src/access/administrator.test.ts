import { expect, test } from 'vite-plus/test';

import { recordAccessRoute } from '../database/access-routes.js';
import { nodeCredentials } from '../database/credentials.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { verifyAdministrator } from './administrator.js';
import { accessFixture } from './fixture.js';

test('verification needs an approved access route, a fresh SSH login with real root sudo, and the current pairing', async () => {
  const { context, node, ssh, world } = await accessFixture();
  await expect(verifyAdministrator(context, node)).rejects.toThrow(/approved/u);
  expect(world.opened).toBe(0);
  recordAccessRoute(context.database, node, ssh);
  await verifyAdministrator(context, node);
  world.sudo = false;
  await expect(verifyAdministrator(context, node)).rejects.toThrow(/sudo/u);
  world.sudo = true;
  world.matches = false;
  await expect(verifyAdministrator(context, node)).rejects.toThrow(/pairing/u);
  nodeCredentials(context.database).revoke(node, new Date().toISOString());
  await expect(verifyAdministrator(context, node)).rejects.toThrow(/pairing/u);
  expect(world.opened).toBe(3);
  expect(world.closed).toBe(3);
  expect(new Set(world.folders).size).toBe(3);
});

test('an adopted route cannot be displaced or repinned by server access', async () => {
  const { context, node, ssh, world } = await accessFixture();
  recordAccessRoute(context.database, node, ssh);
  sshRoutes(context.database).record(
    node,
    { account: 'handspike', address: 'other.example.com', port: 22 },
    new Date().toISOString(),
  );
  await expect(verifyAdministrator(context, node)).rejects.toThrow(/adoption/u);
  expect(world.opened).toBe(0);
});
