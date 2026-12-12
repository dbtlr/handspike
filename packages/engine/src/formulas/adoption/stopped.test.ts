import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { ScriptedProgram } from '../../executor/scripted.js';
import { operation } from '../../formula/formula.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import { agentStopped } from './stopped.js';
import type { StoppedInputs } from './stopped.js';

const label = 'dev.handspike.agent';

/** The service on each system that the Hub stops: the user unit, and the LaunchDaemon. */
const systems = [{ system: 'linux' }, { system: 'macos', unit: 'daemon' }] as const;

/**
 * A machine whose Agent runs or not, with systemd's and launchd's answers scripted. `restarting`
 * is an Agent its manager waits to start again: systemd answers `activating`, launchd prints the
 * job loaded but not running.
 */
function machine(running: boolean, restarting = false, unloadAfterPrints = 0) {
  const root = makeScratchDirectory('stopped');
  const world = { running: running || restarting, printsUntilUnloaded: 0 };
  const programs: Record<string, ScriptedProgram> = {
    id: () => ok('1001\n'),
    systemctl: (args, options) => {
      expect(options?.env?.XDG_RUNTIME_DIR).toBe('/run/user/1001');
      if (args[1] === 'stop') {
        expect(args).toEqual(['--user', 'stop', `${label}.service`]);
        world.running = false;
        return ok();
      }
      if (!world.running) {
        return { code: 3, stdout: 'inactive\n', stderr: '' };
      }
      return restarting ? { code: 3, stdout: 'activating\n', stderr: '' } : ok('active\n');
    },
    launchctl: (args) => {
      if (args[0] === 'bootout') {
        expect(args).toEqual(['bootout', `system/${label}`]);
        // launchd may answer the bootout before it has unloaded the job.
        world.printsUntilUnloaded = unloadAfterPrints;
        world.running = unloadAfterPrints > 0;
        return ok();
      }
      if (world.printsUntilUnloaded > 0) {
        world.printsUntilUnloaded -= 1;
        world.running = world.printsUntilUnloaded > 0;
      }
      if (!world.running) {
        return fails(113, 'Could not find service');
      }
      return ok(restarting ? '\tstate = not running\n' : '\tstate = running\n');
    },
  };
  const executor = rootedExecutor(root, programs);
  const run = (inputs: StoppedInputs) =>
    runWith(executor, [operation(agentStopped, inputs)], join(root, 'backups'));
  return { executor, run, world };
}

test('agent.stopped is named for the account, and asks nothing when no stop is asked for', async () => {
  const { executor, run } = machine(true);
  const inputs = { account: 'user', stopped: false, system: 'linux' } as const;
  expect(operation(agentStopped, inputs).id).toBe('agent.stopped:user');
  expect([agentStopped.privilege, agentStopped.version]).toEqual(['sudo', 1]);
  expect((await run(inputs))[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([]);
});

test('on Linux, a running Agent’s user unit is stopped as the account', async () => {
  const { executor, run, world } = machine(true);
  expect((await run({ account: 'user', stopped: true, system: 'linux' }))[0]?.status).toBe(
    'completed',
  );
  expect(world.running).toBe(false);
  expect(executor.calls).toContainEqual(['systemctl', '--user', 'stop', `${label}.service`]);
});

test('on macOS, a running Agent’s LaunchDaemon is booted out', async () => {
  const { executor, run, world } = machine(true);
  expect(
    (await run({ account: 'user', stopped: true, system: 'macos', unit: 'daemon' }))[0]?.status,
  ).toBe('completed');
  expect(world.running).toBe(false);
  expect(executor.calls).toContainEqual(['launchctl', 'bootout', `system/${label}`]);
});

test('an Agent that is not running holds, and nothing is stopped', async () => {
  for (const system of systems) {
    const { executor, run } = machine(false);
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    expect((await run({ account: 'user', stopped: true, ...system }))[0]).toMatchObject({
      status: 'completed',
      detail: 'already holds',
    });
    expect(executor.calls.map((call) => call[1])).not.toContain('stop');
    expect(executor.calls.map((call) => call[0] === 'launchctl' && call[1])).not.toContain(
      'bootout',
    );
  }
});

test('an Agent its manager waits to start again is stopped too, on both systems', async () => {
  for (const system of systems) {
    const { run, world } = machine(false, true);
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    const [result] = await run({ account: 'user', stopped: true, ...system });
    expect(result?.status).toBe('completed');
    expect(result?.detail).not.toBe('already holds');
    expect(world.running).toBe(false);
  }
});

test('a LaunchDaemon launchd unloads a moment after the bootout still counts as stopped', async () => {
  const { run, world } = machine(true, false, 3);
  const [result] = await run({ account: 'user', stopped: true, system: 'macos', unit: 'daemon' });
  expect(result?.status).toBe('completed');
  expect(world.running).toBe(false);
});

test("on macOS, a running login-session agent is booted out of the account's own domain, as the account", async () => {
  const root = makeScratchDirectory('stopped-login-session');
  const world = { loaded: true };
  const executor = rootedExecutor(root, {
    id: () => ok('502\n'),
    launchctl: (args) => {
      if (args[0] === 'bootout') {
        expect(args).toEqual(['bootout', `gui/502/${label}`]);
        world.loaded = false;
        return ok();
      }
      expect(args).toEqual(['print', `gui/502/${label}`]);
      return world.loaded ? ok('\tstate = running\n') : fails(113, 'Could not find service');
    },
  });
  const inputs = {
    account: 'user',
    stopped: true,
    system: 'macos',
    unit: 'login-session',
  } as const;
  const [result] = await runWith(executor, [operation(agentStopped, inputs)], join(root, 'b'));
  expect(result?.status).toBe('completed');
  expect(world.loaded).toBe(false);
});

test('on macOS with no desktop session, a login-session agent is not loaded, so it holds', async () => {
  const root = makeScratchDirectory('stopped-no-session');
  const executor = rootedExecutor(root, {
    id: () => ok('502\n'),
    launchctl: () => fails(125, 'Domain does not support specified action'),
  });
  const inputs = {
    account: 'user',
    stopped: true,
    system: 'macos',
    unit: 'login-session',
  } as const;
  const [result] = await runWith(executor, [operation(agentStopped, inputs)], join(root, 'b'));
  expect(result).toMatchObject({ detail: 'already holds', status: 'completed' });
});

/**
 * A machine whose user bus socket does not exist, with the system manager's answer for the
 * account's `user@1001.service` scripted.
 */
async function missingUserBus(manager: { code: number; stdout: string }) {
  const root = makeScratchDirectory('stopped-fresh');
  const calls: string[][] = [];
  const executor = rootedExecutor(root, {
    id: () => ok('1001\n'),
    systemctl: (args) => {
      calls.push([...args]);
      if (args[0] !== '--user') {
        expect(args).toEqual(['is-active', 'user@1001.service']);
        return { ...manager, stderr: '' };
      }
      return {
        code: 1,
        stdout: '',
        stderr:
          'Failed to connect to user scope bus via local transport: No such file or directory',
      };
    },
  });
  const [result] = await runWith(
    executor,
    [operation(agentStopped, { account: 'user', stopped: true, system: 'linux' })],
    join(root, 'backups'),
  );
  return { calls, result };
}

test('on a fresh machine, a user manager that does not run, as systemd confirms, runs no Agent, so nothing is stopped', async () => {
  for (const manager of [
    { code: 3, stdout: 'inactive\n' },
    { code: 3, stdout: 'failed\n' },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    const { calls, result } = await missingUserBus(manager);
    expect(result).toMatchObject({ detail: 'already holds', status: 'completed' });
    expect(calls.every((args) => args.includes('is-active'))).toBe(true);
  }
});

test('a missing user bus while systemd says the user manager is active could hide a running Agent, so it fails', async () => {
  for (const manager of [
    { code: 0, stdout: 'active\n' },
    { code: 3, stdout: 'reloading\n' },
  ]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    const { result } = await missingUserBus(manager);
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('No such file or directory');
    expect(result?.detail).toContain(manager.stdout.trim());
  }
});

test('an answer systemd gives no state in, other than a user manager with no bus, fails rather than guess', async () => {
  const root = makeScratchDirectory('stopped-reset');
  const executor = rootedExecutor(root, {
    id: () => ok('1001\n'),
    systemctl: () => ({
      code: 1,
      stdout: '',
      stderr: 'Failed to get unit state: Connection reset by peer',
    }),
  });
  const [result] = await runWith(
    executor,
    [operation(agentStopped, { account: 'user', stopped: true, system: 'linux' })],
    join(root, 'backups'),
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Connection reset by peer');
});

test('a user bus that refuses the account, rather than missing, could hide a running Agent, so it fails', async () => {
  const root = makeScratchDirectory('stopped-denied');
  const executor = rootedExecutor(root, {
    id: () => ok('1001\n'),
    systemctl: () => ({
      code: 1,
      stdout: '',
      stderr: 'Failed to connect to user scope bus via local transport: Permission denied',
    }),
  });
  const [result] = await runWith(
    executor,
    [operation(agentStopped, { account: 'user', stopped: true, system: 'linux' })],
    join(root, 'backups'),
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Permission denied');
});

test('a user manager still starting is waited for, then its answer counts', async () => {
  const root = makeScratchDirectory('stopped-starting');
  let userLooks = 0;
  const executor = rootedExecutor(root, {
    id: () => ok('1001\n'),
    systemctl: (args) => {
      if (args[0] !== '--user') {
        return { code: 3, stdout: 'activating\n', stderr: '' };
      }
      userLooks += 1;
      return userLooks <= 2
        ? {
            code: 1,
            stdout: '',
            stderr:
              'Failed to connect to user scope bus via local transport: No such file or directory',
          }
        : { code: 3, stdout: 'inactive\n', stderr: '' };
    },
  });
  const [result] = await runWith(
    executor,
    [operation(agentStopped, { account: 'user', stopped: true, system: 'linux' })],
    join(root, 'backups'),
  );
  expect(result).toMatchObject({ detail: 'already holds', status: 'completed' });
  expect(userLooks).toBe(3);
});
