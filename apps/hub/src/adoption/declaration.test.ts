import { expect, test } from 'vite-plus/test';

import { readDeclaration } from './declaration.js';

const declared = {
  account: 'user',
  address: '192.0.2.10',
  bootstrap: { account: 'admin', password: 'bootstrap-password' },
  builds: { 'linux-arm64': '/builds/handspike-agent-linux-arm64' },
  host_keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
  hub_url: 'http://hub.example.com:7420/',
  node: 'node-a',
  system: 'linux',
};

test('a declaration is read with its defaults and the Hub origin', () => {
  const read = readDeclaration(declared);
  expect(read).toEqual({
    declaration: {
      account: 'user',
      address: '192.0.2.10',
      agentPort: 7421,
      bootstrap: { account: 'admin', password: 'bootstrap-password' },
      builds: { 'linux-arm64': '/builds/handspike-agent-linux-arm64' },
      hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
      hubOrigin: 'http://hub.example.com:7420',
      node: 'node-a',
      port: 22,
      system: 'linux',
    },
    ok: true,
  });
});

test('an unknown key is refused at every level, naming where', () => {
  const top = readDeclaration({ ...declared, extra: 1 });
  expect(top.ok).toBe(false);
  const nested = readDeclaration({ ...declared, bootstrap: { ...declared.bootstrap, key: 'x' } });
  expect(nested.ok ? [] : nested.issues.join('\n')).toMatch(/bootstrap/u);
});

test('missing host keys, a relative build, an unknown target, and a bad Hub URL are refused', () => {
  for (const bad of [
    { ...declared, host_keys: [] },
    { ...declared, builds: { 'linux-arm64': 'builds/agent' } },
    { ...declared, builds: { 'plan9-x64': '/builds/agent' } },
    { ...declared, hub_url: 'http://hub.example.com:7420/api' },
    { ...declared, system: 'windows' },
    { ...declared, node: 'Node_A' },
  ]) {
    expect(readDeclaration(bad).ok).toBe(false);
  }
});

test("the managed account cannot be the Hub's own", () => {
  const read = readDeclaration({ ...declared, account: 'handspike' });
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(/Hub's own account/u);
});

test('a bootstrap password shorter than 8 characters is refused, saying why', () => {
  const read = readDeclaration({ ...declared, bootstrap: { account: 'admin', password: 'admin' } });
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(/at least 8 characters.*removed/u);
});

test('the managed account cannot be root', () => {
  const read = readDeclaration({ ...declared, account: 'root' });
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(/account: the Agent never runs as root/u);
});
