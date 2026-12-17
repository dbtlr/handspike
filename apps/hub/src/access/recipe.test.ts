import { expect, test } from 'vite-plus/test';

import { readRecipe } from './recipe.js';

const ssh = {
  address: 'server.example.com',
  administrator: 'operator',
  host_keys: ['ssh-ed25519 AAAA'],
  managed_account: 'user',
};
const server = { node: 'node-a', ssh };
const recipe = {
  account: 'extra',
  keys: [{ device: 'desk', key: 'ssh-ed25519 AAAA desk' }],
  pattern: 'server',
  servers: [server],
};

test('server access needs explicit selection and creation, and leaves a Node without SSH for its operator', () => {
  const result = readRecipe({ ...recipe, servers: [server, { node: 'node-b' }] });
  expect(result).toMatchObject({
    declaration: {
      create: false,
      keys: [{ key: 'ssh-ed25519 AAAA' }],
      mode: 'additive',
      servers: [{ ssh: { port: 22 } }, { node: 'node-b' }],
    },
    ok: true,
  });
  for (const change of [
    { pattern: undefined },
    { keys: undefined, mode: 'exact' },
    { account: 'root' },
    { account: 'operator' },
    { account: 'user' },
    { account: 'handspike' },
    { servers: [server, server] },
    { servers: [{ node: 'node-a', ssh: { ...ssh, password: 'private' } }] },
    { keys: [{ device: 'desk', key: 'ssh-ed25519 AAAA\nssh-ed25519 BBBB' }] },
    { keys: [{ device: 'desk', key: '-----BEGIN OPENSSH PRIVATE KEY-----' }] },
    { keys: [{ device: 'desk', key: 'command="date" ssh-ed25519 AAAA' }] },
  ]) {
    const invalid = readRecipe({ ...recipe, ...change });
    expect(invalid.ok).toBe(false);
    expect(JSON.stringify(invalid)).not.toMatch(/private|AAAA|BEGIN/iu);
  }
});

test('two selections cannot claim the same SSH endpoint or an alias with the same host key', () => {
  for (const other of [
    { ...ssh, address: 'SERVER.EXAMPLE.COM', host_keys: ['ssh-ed25519 BBBB'] },
    { ...ssh, address: 'alias.example.com' },
  ]) {
    expect(
      readRecipe({ ...recipe, servers: [server, { node: 'node-b', ssh: other }] }),
    ).toMatchObject({ ok: false });
  }
});
