import { expect, test } from 'vite-plus/test';

import { readDeclaration, readInspectionDeclaration } from './declaration.js';

const declared = {
  account: 'user',
  address: '192.0.2.10',
  bootstrap: { account: 'admin', password: 'bootstrap-password' },
  host_keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
  hub_url: 'http://hub.example.com:7420/',
  node: 'node-a',
  pattern: 'server',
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
      hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
      hubOrigin: 'http://hub.example.com:7420',
      node: 'node-a',
      port: 22,
      serverPattern: true,
      system: 'linux',
    },
    ok: true,
  });
});

const accountOnly = { ...declared, bootstrap: { account: 'user', password: 'bootstrap-password' } };

test('without a pattern, the Hub logs in as the one account it manages, and adds no access of its own', () => {
  const { pattern: _pattern, ...plain } = { ...accountOnly, pattern: undefined };
  const read = readDeclaration(plain);
  expect(read.ok && read.declaration.serverPattern).toBe(false);
});

test('without the server pattern, a bootstrap account other than the managed one is refused, saying why', () => {
  const { pattern: _pattern, ...plain } = declared;
  const read = readDeclaration(plain);
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(
    /bootstrap\.account: .*logs in as user, the account it manages.*"pattern": "server"/u,
  );
});

test('a pattern other than the server pattern is refused', () => {
  expect(readDeclaration({ ...declared, pattern: 'desktop' }).ok).toBe(false);
});

test('an unknown key is refused at every level, naming where', () => {
  const top = readDeclaration({ ...declared, extra: 1 });
  expect(top.ok).toBe(false);
  const nested = readDeclaration({ ...declared, bootstrap: { ...declared.bootstrap, key: 'x' } });
  expect(nested.ok ? [] : nested.issues.join('\n')).toMatch(/bootstrap/u);
});

test('missing host keys, builds, which the builds folder holds, and a bad Hub URL are refused', () => {
  for (const bad of [
    { ...declared, host_keys: [] },
    { ...declared, builds: { 'linux-arm64': '/builds/agent' } },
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

test('inspection and adoption accept the same named checks and reject other instructions', () => {
  const { address, bootstrap, host_keys } = declared;
  const checks = { needs_facts: ['git', 'program:editor', 'writable:~/bin'] };
  const minimal = { address, bootstrap, host_keys, ...checks };
  const full = { ...declared, ...checks };
  for (const input of [minimal, full]) {
    expect(readInspectionDeclaration(input)).toEqual({
      declaration: {
        address,
        bootstrap,
        hostKeys: host_keys,
        needsFacts: checks.needs_facts,
        port: 22,
      },
      ok: true,
    });
    expect(readInspectionDeclaration({ ...input, unknown: 1 }).ok).toBe(false);
    expect(readInspectionDeclaration({ ...input, needs_facts: ['whoami'] }).ok).toBe(false);
  }
  expect(readDeclaration(minimal).ok).toBe(false);
  expect(readDeclaration(full)).toMatchObject({
    declaration: { needsFacts: checks.needs_facts },
    ok: true,
  });
  expect(readDeclaration({ ...declared, needs_facts: ['whoami'] }).ok).toBe(false);
});
