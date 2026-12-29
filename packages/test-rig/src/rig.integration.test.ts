import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import { systemHost } from './host.ts';
import { askpassEnv, down, sshArgs, status, up } from './index.ts';
import type { Machine, Rig } from './index.ts';
import { MACHINE_KINDS } from './machines.ts';
import { readPassword } from './state.ts';

// Starts real VMs, so it runs only on a Mac with Tart, and only when asked: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';

async function loginReport(rig: Rig, machine: Machine): Promise<string> {
  const result = await systemHost.run(
    [
      ...sshArgs(machine, rig.knownHostsFile),
      "id -un && sudo -S -p '' sshd -T | grep -i '^denyusers'",
    ],
    {
      env: askpassEnv(machine),
      stdin: `${readPassword(machine.passwordFile)}\n`,
      timeoutMs: 30_000,
    },
  );
  expect(result.stderr).not.toMatch(/Permission denied|Host key verification failed/);
  return result.stdout;
}

/** The accounts on a Linux test machine that a password can log in to. */
async function accountsWithPassword(rig: Rig, kind: Machine['kind']): Promise<string[]> {
  const name = rig.machines.find((machine) => machine.kind === kind)?.name ?? '';
  const shadow = await systemHost.run(['tart', 'exec', name, 'sudo', 'cat', '/etc/shadow']);
  expect(shadow.code).toBe(0);
  return shadow.stdout
    .split('\n')
    .map((line) => line.split(':'))
    .filter(([, hash]) => hash !== undefined && !/^[!*]/u.test(hash))
    .map(([account]) => account!);
}

/** A login that trusts an empty known_hosts file must be refused before any password is sent. */
async function refusedWithoutRecordedKeys(
  machine: Machine,
  emptyKnownHosts: string,
): Promise<void> {
  const result = await systemHost.run([...sshArgs(machine, emptyKnownHosts), 'true'], {
    env: askpassEnv(machine),
    timeoutMs: 30_000,
  });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toMatch(/Host key verification failed/);
}

/** One full cycle: up, a password login with sudo on each test machine, down. Returns the host keys. */
async function cycle(stateDir: string): Promise<string[]> {
  const rig = await up({ only: [...MACHINE_KINDS], stateDir });
  try {
    expect(rig.machines.map((machine) => machine.kind)).toEqual([...MACHINE_KINDS]);
    const reports = await Promise.all(rig.machines.map((machine) => loginReport(rig, machine)));
    expect(reports).toEqual(rig.machines.map(() => 'user\ndenyusers admin\n'));
    // Debian's image has an account of its own, which the rig bars from SSH instead.
    expect(await accountsWithPassword(rig, 'ubuntu')).toEqual(['user']);
    // Outside the state directory, so `down` still leaves that directory empty and removes it.
    const emptyKnownHosts = join(makeScratchDirectory('test-rig-known-hosts'), 'empty_known_hosts');
    writeFileSync(emptyKnownHosts, '');
    await Promise.all(
      rig.machines.map((machine) => refusedWithoutRecordedKeys(machine, emptyKnownHosts)),
    );
    // Another checkout, which never started a rig, cannot remove this one.
    await expect(down({ stateDir: `${stateDir}-other` })).rejects.toThrow(/Another exists/);
    expect(await status({ stateDir })).toEqual(rig);
    return rig.machines.flatMap((machine) => machine.hostKeys);
  } finally {
    await down({ stateDir }).catch((error: unknown) => {
      // `bun run rig:down` reads only the default state folder, so name this one and how to use it.
      throw new Error(
        `down failed, so the test machines may still run. Their state stays in ${stateDir}; ` +
          `remove them with: bun -e 'await (await import("./packages/test-rig/src/index.ts")).down({ stateDir: process.argv[1] })' ${JSON.stringify(stateDir)}`,
        { cause: error },
      );
    });
  }
}

describe.skipIf(!enabled)('the test rig on this Mac', () => {
  test('starts, accepts a password login with sudo on each test machine, and is removed, twice', async () => {
    // Not a scratch folder that removes itself: `down` removes the state directory, and when `down`
    // fails it keeps the passwords and host keys an operator needs to reach and remove the machines.
    mkdirSync(scratchRoot, { recursive: true });
    const stateDir = mkdtempSync(join(scratchRoot, 'test-rig-integration-'));

    const firstKeys = await cycle(stateDir);
    expect(await status({ stateDir })).toBeNull();
    expect(existsSync(stateDir)).toBe(false);

    const secondKeys = await cycle(stateDir);
    expect(await status({ stateDir })).toBeNull();
    // Every start gives the test machines new host keys.
    expect(secondKeys.some((key) => firstKeys.includes(key))).toBe(false);
  }, 900_000);
});
