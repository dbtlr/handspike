import { expect, test } from 'vite-plus/test';

import {
  bootstrapPasswordFrom,
  readDeclaration,
  readInspectionDeclaration,
} from './declaration.js';

const password = 'bootstrap-password';

const declared = {
  account: 'user',
  address: '192.0.2.10',
  bootstrap: { account: 'admin' },
  host_keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
  hub_url: 'https://hub.example.com:7420/',
  node: 'node-a',
  pattern: 'server',
  system: 'linux',
};

test('a declaration is read with its defaults and the Hub origin', () => {
  const read = readDeclaration(declared, password);
  expect(read).toEqual({
    declaration: {
      account: 'user',
      address: '192.0.2.10',
      agentPort: 7421,
      bootstrap: { account: 'admin', password },
      hostKeys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample'],
      hubOrigin: 'https://hub.example.com:7420',
      node: 'node-a',
      port: 22,
      serverPattern: true,
      system: 'linux',
    },
    ok: true,
  });
});

const accountOnly = { ...declared, bootstrap: { account: 'user' } };

test('without a pattern, the Hub logs in as the one account it manages, and adds no access of its own', () => {
  const { pattern: _pattern, ...plain } = { ...accountOnly, pattern: undefined };
  const read = readDeclaration(plain, password);
  expect(read.ok && read.declaration.serverPattern).toBe(false);
});

test('without the server pattern, a bootstrap account other than the managed one is refused, saying why', () => {
  const { pattern: _pattern, ...plain } = declared;
  const read = readDeclaration(plain, password);
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(
    /bootstrap\.account: .*logs in as user, the account it manages.*"pattern": "server"/u,
  );
});

test('a pattern other than the server pattern is refused', () => {
  expect(readDeclaration({ ...declared, pattern: 'desktop' }, password).ok).toBe(false);
});

test('an unknown key is refused at every level, naming where', () => {
  const top = readDeclaration({ ...declared, extra: 1 }, password);
  expect(top.ok).toBe(false);
  const nested = readDeclaration(
    { ...declared, bootstrap: { ...declared.bootstrap, key: 'x' } },
    password,
  );
  expect(nested.ok ? [] : nested.issues.join('\n')).toMatch(/bootstrap/u);
});

test('missing host keys, builds, which the builds folder holds, and a bad Hub URL are refused', () => {
  for (const bad of [
    { ...declared, host_keys: [] },
    { ...declared, builds: { 'linux-arm64': '/builds/agent' } },
    { ...declared, hub_url: 'https://hub.example.com:7420/api' },
    { ...declared, hub_url: 'http://hub.example.com:7420' },
    { ...declared, system: 'windows' },
    { ...declared, node: 'Node_A' },
  ]) {
    expect(readDeclaration(bad, password).ok).toBe(false);
  }
});

test("the managed account cannot be the Hub's own", () => {
  const read = readDeclaration({ ...declared, account: 'handspike' }, password);
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(/Hub's own account/u);
});

test('a declaration that still holds the bootstrap password is refused, naming the field and never its value', () => {
  const secret = 'lantern quarry drifts north';
  for (const read of [
    readDeclaration({ ...declared, bootstrap: { account: 'admin', password: secret } }, password),
    readInspectionDeclaration(
      { ...declared, bootstrap: { account: 'admin', password: secret } },
      password,
    ),
    readInspectionDeclaration(
      {
        address: declared.address,
        bootstrap: { account: 'admin', password: secret },
        host_keys: declared.host_keys,
      },
      password,
    ),
  ]) {
    const issues = read.ok ? '' : read.issues.join('\n');
    expect(issues).toMatch(/bootstrap\.password: .*standard input/u);
    expect(issues).not.toContain(secret);
  }
});

test('the bootstrap password is read from standard input, refusing one shorter than 8 characters', () => {
  expect(bootstrapPasswordFrom('orchard pebble\n')).toEqual({
    ok: true,
    password: 'orchard pebble',
  });
  expect(bootstrapPasswordFrom('orchard pebble\r\n')).toEqual({
    ok: true,
    password: 'orchard pebble',
  });
  const short = bootstrapPasswordFrom('admin\n');
  expect(short.ok ? '' : short.issue).toMatch(/at least 8 characters.*removed/u);
  for (const bad of ['', '\n', 'first line\nsecond line\n']) {
    const read = bootstrapPasswordFrom(bad);
    expect(read.ok).toBe(false);
    expect(read.ok ? '' : read.issue).not.toContain('second');
  }
});

test('the managed account cannot be root', () => {
  const read = readDeclaration({ ...declared, account: 'root' }, password);
  expect(read.ok ? '' : read.issues.join('\n')).toMatch(/account: the Agent never runs as root/u);
});

test('inspection and adoption accept the same named checks and reject other instructions', () => {
  const { address, bootstrap, host_keys } = declared;
  const checks = { needs_facts: ['git', 'program:editor', 'writable:~/bin'] };
  const minimal = { address, bootstrap, host_keys, ...checks };
  const full = { ...declared, ...checks };
  for (const input of [minimal, full]) {
    expect(readInspectionDeclaration(input, password)).toEqual({
      declaration: {
        address,
        bootstrap: { ...bootstrap, password },
        hostKeys: host_keys,
        needsFacts: checks.needs_facts,
        port: 22,
      },
      ok: true,
    });
    expect(readInspectionDeclaration({ ...input, unknown: 1 }, password).ok).toBe(false);
    expect(readInspectionDeclaration({ ...input, needs_facts: ['whoami'] }, password).ok).toBe(
      false,
    );
  }
  expect(readDeclaration(minimal, password).ok).toBe(false);
  expect(readDeclaration(full, password)).toMatchObject({
    declaration: { needsFacts: checks.needs_facts },
    ok: true,
  });
  expect(readDeclaration({ ...declared, needs_facts: ['whoami'] }, password).ok).toBe(false);
});

test('a check that holds the bootstrap password is refused without quoting it', () => {
  const checks = { needs_facts: [`program:${password}`] };
  for (const read of [
    readDeclaration({ ...declared, ...checks }, password),
    readInspectionDeclaration({ ...declared, ...checks }, password),
  ]) {
    const issues = read.ok ? '' : read.issues.join('\n');
    expect(issues).toMatch(/needs_facts: .*contains the bootstrap password/u);
    expect(issues).not.toContain(password);
  }
});
