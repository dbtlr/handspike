import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { sha256 } from '@handspike/engine/capture/files.js';
import { expect, test } from 'vite-plus/test';

import { hubKey } from '../adoption/hub-key.js';
import { accessRoute } from '../database/access-routes.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { failedNetworkChange } from '../network/fixture.js';
import { SudoRefusedError } from '../ssh/errors.js';
import { manageAccess } from './access.js';
import { accessFixture } from './fixture.js';
import type { AccessRecipe } from './recipe.js';

async function scenario() {
  const f = await accessFixture();
  const device = (await hubKey(f.host, join(f.host.cwd, 'device'))).publicKey
    .split(' ')
    .slice(0, 2)
    .join(' ');
  const recipe: AccessRecipe = {
    account: 'extra',
    create: false,
    keys: [{ device: f.node, key: device }],
    mode: 'additive',
    pattern: 'server',
    servers: [{ node: f.node, ssh: f.ssh }],
  };
  const context = { ...f.context, host: f.host, now: () => new Date().toISOString() };
  const run = async (digests?: string[], lastKey = false) =>
    manageAccess(context, recipe, digests && { digests, lastKey });
  return { ...f, context, device, recipe, run };
}

test('a keys-only plan holds a missing account by name, granting no route and creating nothing', async () => {
  const { node, run, root, home, context } = await scenario();
  expect(await run()).toMatchObject({
    servers: [
      {
        detail: expect.stringMatching(/extra.*missing.*create/u),
        node,
        status: 'held',
      },
    ],
  });
  expect(root.calls.some(([program]) => program === 'useradd')).toBe(false);
  expect(existsSync(home('extra'))).toBe(false);
  expect(accessRoute(context.database, node)).toBeUndefined();
});

test('creating an additional account requires the reviewed plan and rechecks recovery after each change', async () => {
  const { node, ssh, recipe, run, home, context, world, device } = await scenario();
  recipe.create = true;
  const {
    servers: [planned],
  } = await run();
  expect(planned).toMatchObject({
    plan: { add: [{ device: node }], create: true, grantRoute: true },
    status: 'planned',
  });
  const digest = planned!.plan!.digest;
  expect(accessRoute(context.database, node)).toBeUndefined();
  expect(await run(['0'.repeat(64)])).toMatchObject({ servers: [{ status: 'unconfirmed' }] });
  expect(existsSync(home('extra'))).toBe(false);
  expect(accessRoute(context.database, node)).toBeUndefined();
  const opened = world.opened;
  const result = await run([digest]);
  expect(result).toMatchObject({ servers: [{ run: expect.any(String), status: 'confirmed' }] });
  expect(world.opened - opened).toBeGreaterThanOrEqual(3);
  expect(accessRoute(context.database, node)).toEqual(ssh);
  expect(readFileSync(join(home('extra'), '.ssh/authorized_keys'), 'utf8')).toBe(
    `${device} ${node}\n`,
  );
  expect(JSON.stringify([planned, result])).not.toContain(device);
  const {
    servers: [again],
  } = await run();
  expect(again).toMatchObject({ plan: { add: [], create: false, grantRoute: false, remove: [] } });
  expect((await run([again!.plan!.digest])).servers[0]).toMatchObject({ status: 'confirmed' });
});

test('a newly discovered last-key removal needs a fresh plan, separate approval and a second working administrator login', async () => {
  const { node, recipe, run, world, home, device, host } = await scenario();
  const other = (await hubKey(host, join(host.cwd, 'other'))).publicKey;
  const file = join(home('extra'), '.ssh/authorized_keys');
  mkdirSync(join(home('extra'), '.ssh'), { mode: 0o700, recursive: true });
  writeFileSync(file, `${device}\n${other}\n`, { mode: 0o600 });
  recipe.keys = [{ device: node, key: device, revoke: true }];
  const initial = (await run()).servers[0]!.plan!;
  expect(initial.lastKey).toBe(false);
  writeFileSync(file, `${device}\n`);
  const stale = (await run([initial.digest], true)).servers[0]!;
  expect(stale).toMatchObject({
    plan: { lastKey: true, warning: expect.stringMatching(/last authorized key/u) },
    status: 'unconfirmed',
  });
  const approved = [stale.plan!.digest];
  expect(await run(approved)).toMatchObject({
    servers: [{ detail: expect.stringContaining('--approve-last-key'), status: 'unconfirmed' }],
  });
  expect(readFileSync(file, 'utf8')).toBe(`${device}\n`);
  world.rejectLogin = world.opened + 2;
  expect(await run(approved, true)).toMatchObject({
    servers: [{ detail: expect.stringMatching(/recovery/u), status: 'unconfirmed' }],
  });
  expect(readFileSync(file, 'utf8')).toBe(`${device}\n`);
  const result = (await run(approved, true)).servers[0];
  expect(result).toMatchObject({ revoked: [node], status: 'confirmed' });
  expect(readFileSync(file, 'utf8')).toBe('');
});

const entry = (text: string) => ({ mode: 0o600, sha256: sha256(text) });

test('a key change refused over what a crash left behind names it, and changes nothing', async () => {
  const { home, run, device } = await scenario();
  const folder = join(home('extra'), '.ssh');
  const file = join(folder, 'authorized_keys');
  const left = join(folder, `.handspike-${sha256('authorized_keys').slice(0, 16)}-abc123`, 'new');
  mkdirSync(dirname(left), { mode: 0o700, recursive: true });
  writeFileSync(file, '# current\n', { mode: 0o600 });
  // A save that a replacement displaced just before it was killed, unlike either entry it knew.
  writeFileSync(left, '# a save\n', { mode: 0o600 });
  writeFileSync(
    join(dirname(left), 'record'),
    JSON.stringify({ expected: entry('# before\n'), next: entry('# current\n') }),
  );
  const planned = (await run()).servers[0]!;
  expect(planned.status).toBe('planned');
  const refused = (await run([planned.plan!.digest])).servers[0]!;
  expect(refused).toMatchObject({
    detail: expect.stringContaining(left),
    status: 'unconfirmed',
  });
  expect(refused.detail).not.toContain(device);
  expect(readFileSync(file, 'utf8')).toBe('# current\n');
  expect(readFileSync(left, 'utf8')).toBe('# a save\n');
});

test('a device that reappears during the post-change login is not reported as revoked', async () => {
  const { world, home, node, recipe, run, device, host } = await scenario();
  const other = (await hubKey(host, join(host.cwd, 'other'))).publicKey;
  const file = join(home('extra'), '.ssh/authorized_keys');
  mkdirSync(join(home('extra'), '.ssh'), { mode: 0o700, recursive: true });
  const original = `${device}\n${other}\n`;
  writeFileSync(file, original, { mode: 0o600 });
  recipe.keys = [{ device: node, key: device, revoke: true }];
  const plan = (await run()).servers[0]!.plan!;
  world.onLogin = (number) => {
    if (number === 3) {
      writeFileSync(file, original);
    }
  };
  const result = (await run([plan.digest])).servers[0];
  expect(result).toMatchObject({ revoked: [], run: expect.any(String), status: 'unconfirmed' });
  expect(readFileSync(file, 'utf8')).toBe(original);
});

test('approval binds the route, device, administrator key, pairing and account creation decision', async () => {
  const { recipe, run, ssh, node, context, home, host, replacePairing } = await scenario();
  recipe.create = true;
  const plan = (await run()).servers[0]!.plan!;
  expect(plan).toMatchObject({
    hostKeyFingerprints: [expect.stringMatching(/^SHA256:/u)],
    managedAccount: 'user',
  });
  const changed = async () => {
    expect((await run([plan.digest])).servers[0]?.status).toBe('unconfirmed');
    expect(accessRoute(context.database, node)).toBeUndefined();
    expect(existsSync(home('extra'))).toBe(false);
  };
  ssh.port = 2222;
  await changed();
  ssh.port = 22;
  recipe.mode = 'exact';
  await changed();
  recipe.mode = 'additive';
  const alternate = await hubKey(host, join(host.cwd, 'alternate'));
  const key = recipe.keys[0]!;
  const original = key.key;
  key.key = alternate.publicKey;
  await changed();
  key.key = original;
  const operatorKey = context.keyFile;
  context.keyFile = alternate.keyFile;
  await changed();
  context.keyFile = operatorKey;
  replacePairing();
  await changed();
});

test('one refused server stays unconfirmed with a safe diagnostic while a reachable one revokes the device', async () => {
  const { context, node, recipe, ssh, home, device, host } = await scenario();
  const remote = nodeIdentitySchema.parse('node-b');
  pairForTest(context.database, remote, new Date().toISOString());
  const secondHost = (await hubKey(host, join(host.cwd, 'server-b'))).publicKey
    .split(' ')
    .slice(0, 2)
    .join(' ');
  recipe.servers.unshift({
    node: remote,
    ssh: { ...ssh, address: 'node-b.example.com', host_keys: [secondHost] },
  });
  const other = (await hubKey(host, join(host.cwd, 'other'))).publicKey;
  mkdirSync(join(home('extra'), '.ssh'), { mode: 0o700, recursive: true });
  const file = join(home('extra'), '.ssh/authorized_keys');
  writeFileSync(file, `${device}\n${other}\n`, { mode: 0o600 });
  recipe.keys = [{ device: node, key: device, revoke: true }];
  const original = context.connect;
  const operation = {
    ...context,
    connect: (async (machine, login, options) => {
      if (machine.identity === 'node-b.example.com') {
        throw new SudoRefusedError('private diagnostic');
      }
      return original(machine, login, options);
    }) satisfies typeof original,
  };
  const planned = await manageAccess(operation, recipe);
  expect(planned.servers[0]).toMatchObject({
    detail: expect.stringMatching(/non-interactive sudo/u),
    status: 'held',
  });
  const digest = planned.servers[1]!.plan!.digest;
  const result = await manageAccess(operation, recipe, { digests: [digest], lastKey: false });
  expect(result.servers).toMatchObject([
    { node: remote, status: 'unconfirmed' },
    { node, revoked: [node], status: 'confirmed' },
  ]);
  expect(JSON.stringify(result)).not.toContain('private diagnostic');
  expect(readFileSync(file, 'utf8')).toBe(`${other}\n`);
});

test('new macOS Remote Login membership must be visible in a newly approved creation plan', async () => {
  const { world, host, run, recipe, root } = await scenario();
  world.mac = true;
  mkdirSync(join(host.cwd, 'Users'));
  recipe.create = true;
  const first = (await run()).servers[0]!.plan!;
  expect(first).toMatchObject({ addToRemoteLogin: false, create: true });
  world.remoteLoginGroup = true;
  expect((await run([first.digest])).servers[0]).toMatchObject({
    plan: { addToRemoteLogin: true },
    status: 'unconfirmed',
  });
  expect(root.calls.some((call) => call.includes('-create'))).toBe(false);
});

test.each([{ administrator: 'operator2' }, { agent_state: '~/moved' }, { port: 2222 }])(
  'explain the fixed route when a recipe changes %o after approval',
  async (change) => {
    const { run, ssh, recipe, world } = await scenario();
    recipe.create = true;
    const digest = (await run()).servers[0]!.plan!.digest;
    expect((await run([digest])).servers[0]?.status).toBe('confirmed');
    const opened = world.opened;
    Object.assign(ssh, change);
    expect((await run()).servers[0]).toMatchObject({
      detail: expect.stringMatching(/approved SSH route is fixed.*cannot change/u),
      status: 'held',
    });
    expect(world.opened).toBe(opened);
  },
);

test('a network hold blocks SSH access work before opening any connection', async () => {
  const { context, node, run, world } = await scenario();
  failedNetworkChange(context.database, node, context.now());
  expect((await run()).servers[0]?.detail).toContain('verify-network');
  expect(world.opened).toBe(0);
});
