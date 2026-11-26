import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, test } from 'vite-plus/test';

import { systemHost } from './host.ts';
import { askpassEnv, down, sshArgs, status, up } from './index.ts';
import type { Machine, Rig } from './index.ts';
import { readPassword } from './state.ts';

// Starts real VMs, so it runs only on a Mac with Tart, and only when asked: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const SCRATCH = resolve(import.meta.dirname, '../../../.scratch');
// .scratch is gitignored, so a fresh checkout has none.
mkdirSync(SCRATCH, { recursive: true });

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

/** One full cycle: up, a password login with sudo on each test machine, down. Returns the host keys. */
async function cycle(stateDir: string): Promise<string[]> {
  const rig = await up({ stateDir });
  try {
    expect(rig.machines.map((machine) => machine.kind)).toEqual(['linux', 'macos']);
    const reports = await Promise.all(rig.machines.map((machine) => loginReport(rig, machine)));
    expect(reports).toEqual(['user\ndenyusers admin\n', 'user\ndenyusers admin\n']);
    expect(await status({ stateDir })).toEqual(rig);
    return rig.machines.flatMap((machine) => machine.hostKeys);
  } finally {
    await down({ stateDir });
  }
}

describe.skipIf(!enabled)('the test rig on this Mac', () => {
  test('starts, accepts a password login with sudo on each test machine, and is removed, twice', async () => {
    const stateDir = mkdtempSync(join(SCRATCH, 'test-rig-integration-'));

    const firstKeys = await cycle(stateDir);
    expect(await status({ stateDir })).toBeNull();
    expect(existsSync(stateDir)).toBe(false);

    const secondKeys = await cycle(stateDir);
    expect(await status({ stateDir })).toBeNull();
    // Every start gives the test machines new host keys.
    expect(secondKeys.some((key) => firstKeys.includes(key))).toBe(false);
  }, 900_000);
});
