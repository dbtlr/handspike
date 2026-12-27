import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import { knownHostsLines, readRig, RigStateError, writeCredential } from './state.ts';
import type { Machine } from './state.ts';

let stateDir: string;

beforeEach(() => {
  // A quote in the path checks that the askpass script still finds the password file.
  stateDir = makeScratchDirectory("test-rig-state-it's");
});

function machine(overrides: Partial<Machine> = {}): Machine {
  return {
    address: '192.0.2.10',
    askpassFile: '/state/m.askpass',
    hostKeys: ['ssh-ed25519 AAAA1', 'ssh-rsa AAAA2'],
    kind: 'linux',
    name: 'handspike-rig-linux-1a2b3c4d',
    passwordFile: '/state/m.password',
    port: 22,
    user: 'user',
    ...overrides,
  };
}

test('the askpass script prints the password, and only its owner can read either file', async () => {
  writeCredential(stateDir, 'handspike-rig-linux-1a2b3c4d', 'pa$$ word');
  const askpass = join(stateDir, 'handspike-rig-linux-1a2b3c4d.askpass');

  const proc = Bun.spawn({ cmd: [askpass], stdout: 'pipe' });
  expect(await new Response(proc.stdout).text()).toBe('pa$$ word\n');
  expect(statSync(askpass).mode & 0o777).toBe(0o700);
  expect(statSync(join(stateDir, 'handspike-rig-linux-1a2b3c4d.password')).mode & 0o777).toBe(
    0o600,
  );
});

test('the askpass script stays executable under a umask that strips the owner execute bit', () => {
  const previous = process.umask(0o177);
  try {
    writeCredential(stateDir, 'handspike-rig-linux-1a2b3c4d', 'pw');
  } finally {
    process.umask(previous);
  }

  expect(statSync(join(stateDir, 'handspike-rig-linux-1a2b3c4d.askpass')).mode & 0o777).toBe(0o700);
  expect(statSync(join(stateDir, 'handspike-rig-linux-1a2b3c4d.password')).mode & 0o777).toBe(
    0o600,
  );
});

test('writing a credential over a world-readable file makes it owner-only', () => {
  const passwordFile = join(stateDir, 'handspike-rig-linux-1a2b3c4d.password');
  writeFileSync(passwordFile, 'old\n', { mode: 0o644 });

  writeCredential(stateDir, 'handspike-rig-linux-1a2b3c4d', 'new');
  expect(statSync(passwordFile).mode & 0o777).toBe(0o600);
});

test('known_hosts has one line per host key, bracketing a port other than 22', () => {
  expect(
    knownHostsLines([
      machine(),
      machine({ address: '192.0.2.11', hostKeys: ['ssh-ed25519 B'], port: 2222 }),
    ]),
  ).toEqual([
    '192.0.2.10 ssh-ed25519 AAAA1',
    '192.0.2.10 ssh-rsa AAAA2',
    '[192.0.2.11]:2222 ssh-ed25519 B',
  ]);
});

test('readRig returns null when the state directory records no rig', () => {
  expect(readRig(stateDir)).toBeNull();
});

test('readRig rejects a rig.json whose machine lacks a field', () => {
  const { hostKeys: _dropped, ...partial } = machine();
  writeFileSync(join(stateDir, 'rig.json'), JSON.stringify({ machines: [partial] }));
  expect(() => readRig(stateDir)).toThrow(RigStateError);
});

test('readRig rejects a rig.json that is not JSON', () => {
  writeFileSync(join(stateDir, 'rig.json'), '{');
  expect(() => readRig(stateDir)).toThrow(/not valid JSON/);
});
