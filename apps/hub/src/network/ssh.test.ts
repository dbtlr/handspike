import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { planDigest } from '../apply/digest.js';
import { nodeReporter, writeCheckout } from '../apply/fixture.js';
import { planNode } from '../apply/plan.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { sshRoutes } from '../database/ssh-routes.js';
import { knownHostsLines } from '../ssh/known-hosts.js';
import { recoveryLogin } from './ssh.js';

test('an access route requires an operator identity and a new pinned login to the paired Node every time', async () => {
  const { node, context, ssh, world } = await accessFixture();
  recordAccessRoute(context.database, node, ssh);
  const check = recoveryLogin(context);
  await expect(check(node, undefined, context.signal)).rejects.toThrow();
  expect(world.opened).toBe(0);
  await check(node, context.keyFile, context.signal);
  world.matches = false;
  await expect(check(node, context.keyFile, context.signal)).rejects.toThrow();
  expect(world.closed).toBe(2);
  expect(new Set(world.folders).size).toBe(2);
  expect(sshRoutes(context.database).get(node)).toBeUndefined();
});

test('user-only adoption checks the managed login and pairing without sudo or a new pin', async () => {
  const { node, context, ssh, world } = await accessFixture();
  const routes = sshRoutes(context.database);
  routes.record(
    node,
    { account: 'user', address: ssh.address, port: 22 },
    new Date().toISOString(),
  );
  routes.recordManagedAccount(node, 'user');
  world.sudo = false;
  const check = recoveryLogin({
    ...context,
    connect: async (machine, login, options) => {
      expect(login.account).toBe('user');
      expect(options.copy).toBe('login');
      const connection = await context.connect(machine, login, options);
      return {
        ...connection,
        executor: async (as) => {
          expect(as).toBe('login');
          return connection.executor({ account: 'user' });
        },
      };
    },
  });
  await expect(check(node, undefined, context.signal)).rejects.toThrow();
  expect(world.opened).toBe(0);
  mkdirSync(dirname(context.knownHostsFile), { recursive: true });
  writeFileSync(context.knownHostsFile, knownHostsLines(ssh.address, ssh.host_keys));
  await check(node, undefined, context.signal);
  world.matches = false;
  await expect(check(node, undefined, context.signal)).rejects.toThrow();
  expect(world.closed).toBe(2);
});

test('an incomplete adoption holds the network change and its dependents before any push', async () => {
  const { context, node, ssh, world } = await accessFixture();
  const { database } = context;
  const at = new Date().toISOString();
  sshRoutes(database).record(node, { account: 'user', address: ssh.address, port: 22 }, at);
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': `route: {changesNetwork: true, check: 'false', apply: 'true', outputs: [addr]}
later: {check: 'true', apply: 'true', inputs: {IP: {step: route, output: addr}}}`,
  });
  nodeReporter(database, node, () => at).report({
    formulas: [{ name: 'scripts.step', version: 2 }],
  });
  const result = await planNode({ checkout, database, now: () => at }, node, 'operator', {});
  if (result.kind !== 'planned') {
    throw new Error(JSON.stringify(result));
  }
  expect(result.plan.run).toEqual([]);
  expect(result.plan.held).toMatchObject([
    {
      id: 'scripts.step:route',
      reason: {
        kind: 'requires-held',
        operation: expect.stringContaining('adopt it again to record it'),
      },
    },
    {
      id: 'scripts.step:later',
      reason: { kind: 'requires-held', operation: 'scripts.step:route' },
    },
  ]);
  expect(world.opened).toBe(0);
});

test('the access identity choice is local and holds the barrier and its dependents until supplied', async () => {
  const {
    context: { database },
    node,
    ssh,
  } = await accessFixture();
  recordAccessRoute(database, node, ssh);
  const at = new Date().toISOString();
  const now = () => at;
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': `route: {changesNetwork: true,check: 'false',apply: 'true',outputs: [addr]}
later: {check: 'true',apply: 'true',inputs: {IP: {step: route, output: addr}}}
other: {check: 'true',apply: 'true'}`,
  });
  nodeReporter(database, node, () => at).report({
    formulas: [{ name: 'scripts.step', version: 2 }],
  });
  const plan = async (identity: boolean) => {
    const result = await planNode({ checkout, database, now }, node, 'operator', { identity });
    if (result.kind !== 'planned') {
      throw new Error(JSON.stringify(result));
    }
    return result.plan;
  };
  const held = await plan(false);
  expect(held.run.map((row) => row.operation.id)).toEqual(['scripts.step:other']);
  expect(held.held.map((row) => row.id)).toEqual(['scripts.step:route', 'scripts.step:later']);
  expect(held.held[0]?.description).toContain('--identity-file');
  const ready = await plan(true);
  expect(ready.run[0]?.operation.network).toBe('access');
  expect(planDigest(held)).not.toBe(planDigest(ready));
});
