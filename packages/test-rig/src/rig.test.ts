import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vite-plus/test';

import type { CommandResult, Host, Launched, RunOptions } from './host.ts';
import { down, status, up } from './rig.ts';
import type { RigDeps } from './rig.ts';

const SCRATCH = resolve(import.meta.dirname, '../../../.scratch');
// .scratch is gitignored, so a fresh checkout has none.
mkdirSync(SCRATCH, { recursive: true });
const HOST_KEYS = 'ssh-ed25519 AAAAkey1 root@guest\necdsa-sha2-nistp256 AAAAkey2 root@guest\n';

const ok = (stdout = ''): CommandResult => ({ code: 0, stderr: '', stdout });
const fail = (stderr: string): CommandResult => ({ code: 1, stderr, stdout: '' });

type FakeVm = { running: boolean; address: string };

/** Stands in for Tart and SSH: keeps a table of VMs and answers each command from it. */
class FakeMac implements Host {
  vms = new Map<string, FakeVm>();
  calls: { argv: string[]; options: RunOptions }[] = [];
  nextAddress = 10;
  /** When set, `tart run` exits at once with this code after writing `runLog` to its log. */
  runExitCode: number | undefined;
  runLog = '';
  /** Runs just before a clone, as another checkout's `up` would between this one's checks. */
  beforeClone: ((name: string) => void) | undefined;
  loginSucceeds = true;
  time = 0;

  run = async (argv: readonly string[], options: RunOptions = {}): Promise<CommandResult> => {
    this.calls.push({ argv: [...argv], options });
    if (argv[0] === 'ssh') {
      return this.loginSucceeds ? ok() : { code: 255, stderr: 'Permission denied', stdout: '' };
    }

    const [, command, ...rest] = argv;
    const vmNamed = (name: string | undefined) =>
      name === undefined ? undefined : this.vms.get(name);
    switch (command) {
      case 'list': {
        const entries = [...this.vms].map(([name, vm]) => ({
          Name: name,
          Running: vm.running,
          State: 'x',
        }));
        return ok(JSON.stringify(entries));
      }
      case 'clone': {
        const name = rest[1] ?? '';
        this.beforeClone?.(name);
        if (this.vms.has(name)) {
          return fail(`VM "${name}" already exists`);
        }
        this.nextAddress += 1;
        this.vms.set(name, { address: `192.0.2.${this.nextAddress}`, running: false });
        return ok();
      }
      case 'set': {
        return vmNamed(rest[0]) ? ok() : fail('no such VM');
      }
      case 'ip': {
        const vm = vmNamed(rest[0]);
        return vm?.running ? ok(`${vm.address}\n`) : fail('no IP');
      }
      case 'exec': {
        const args = rest[0] === '-i' ? rest.slice(1) : rest;
        if (!vmNamed(args[0])?.running) {
          return fail('VM is not running');
        }
        return ok(args.at(-1)?.includes('ssh_host_') && args[1] === 'sh' ? HOST_KEYS : '');
      }
      case 'stop': {
        const vm = vmNamed(rest[0]);
        if (!vm) {
          return fail('no such VM');
        }
        vm.running = false;
        return ok();
      }
      case 'delete': {
        return this.vms.delete(rest[0] ?? '') ? ok() : fail('no such VM');
      }
      default: {
        return fail(`unexpected command ${argv.join(' ')}`);
      }
    }
  };

  launch = (argv: readonly string[], logFile: string): Launched => {
    const vm = this.vms.get(argv[2] ?? '');
    if (this.runExitCode !== undefined) {
      writeFileSync(logFile, this.runLog);
      return { exited: Promise.resolve(this.runExitCode) };
    }
    if (vm) {
      vm.running = true;
    }
    // A VM that keeps running: its exit never resolves.
    return { exited: Promise.withResolvers<number>().promise };
  };

  sleep = async (ms: number): Promise<void> => {
    this.time += ms;
  };

  now = (): number => this.time;

  commandLines(): string[] {
    return this.calls.map((call) => call.argv.join(' '));
  }
}

let stateDir: string;
let mac: FakeMac;
let deps: RigDeps;

beforeEach(() => {
  stateDir = mkdtempSync(join(SCRATCH, 'test-rig-unit-'));
  mac = new FakeMac();
  let count = 0;
  deps = {
    generatePassword: () => {
      count += 1;
      return `secret-${count}`;
    },
    host: mac,
  };
});

afterEach(() => {
  rmSync(stateDir, { force: true, recursive: true });
});

describe('up', () => {
  test('starts both test machines and records how to reach them', async () => {
    const rig = await up({ stateDir }, deps);

    expect(rig.machines.map((machine) => machine.name)).toEqual([
      'handspike-rig-linux',
      'handspike-rig-macos',
    ]);
    const [linux] = rig.machines;
    expect(linux).toMatchObject({ kind: 'linux', port: 22, user: 'user' });
    expect(linux?.address).toMatch(/^192\.0\.2\.\d+$/);
    expect(linux?.hostKeys).toEqual(['ssh-ed25519 AAAAkey1', 'ecdsa-sha2-nistp256 AAAAkey2']);
    expect(readFileSync(join(stateDir, 'known_hosts'), 'utf8')).toContain(
      `${linux?.address} ssh-ed25519 AAAAkey1\n`,
    );
    expect(await status({ stateDir }, deps)).toEqual(rig);
  });

  test('boots each test machine with no window and no shared clipboard', async () => {
    const launched: string[] = [];
    const launch = mac.launch;
    mac.launch = (argv, logFile) => {
      launched.push(argv.join(' '));
      return launch(argv, logFile);
    };
    await up({ only: ['linux'], stateDir }, deps);
    expect(launched).toEqual(['tart run handspike-rig-linux --no-graphics --no-clipboard']);
  });

  test('keeps each password in an owner-only file and off every command line', async () => {
    const rig = await up({ stateDir }, deps);

    for (const machine of rig.machines) {
      expect(statSync(machine.passwordFile).mode & 0o777).toBe(0o600);
    }
    expect(readFileSync(rig.machines[0]?.passwordFile ?? '', 'utf8')).toBe('secret-1\n');
    expect(mac.commandLines().some((line) => line.includes('secret-'))).toBe(false);
    const setups = mac.calls.filter((call) => call.argv.includes('-i'));
    expect(setups.map((call) => call.options.stdin)).toEqual(['secret-1\n', 'secret-2\n']);
  });

  test('starts only the kinds it is given', async () => {
    const rig = await up({ only: ['linux'], stateDir }, deps);
    expect(rig.machines.map((machine) => machine.kind)).toEqual(['linux']);
    expect([...mac.vms.keys()]).toEqual(['handspike-rig-linux']);
  });

  test('refuses while a test machine exists, even one this checkout did not start', async () => {
    mac.vms.set('handspike-rig-macos', { address: '192.0.2.99', running: true });

    await expect(up({ stateDir }, deps)).rejects.toThrow(/already exists.*rig:down/);
    expect(mac.commandLines().some((line) => line.startsWith('tart clone'))).toBe(false);
    expect(mac.vms.has('handspike-rig-macos')).toBe(true);
  });

  test('refuses while the state directory still records a rig', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    mac.vms.clear();

    await expect(up({ stateDir }, deps)).rejects.toThrow(/still records a test rig.*rig:down/);
  });

  test("removes what it started when a VM's tart run exits, and reports Tart's log", async () => {
    mac.runExitCode = 1;
    mac.runLog = 'The number of VMs exceeds the system limit\n';

    await expect(up({ stateDir }, deps)).rejects.toThrow(
      /exited with code 1: The number of VMs exceeds/,
    );
    expect(mac.vms.size).toBe(0);
    expect(existsSync(stateDir)).toBe(false);
  });

  test('removes what it started when the password login never succeeds', async () => {
    mac.loginSucceeds = false;

    await expect(up({ only: ['linux'], stateDir }, deps)).rejects.toThrow(
      /handspike-rig-linux did not accept a password login/,
    );
    expect(mac.vms.size).toBe(0);
  });
});

test('a failed up removes only the VMs it cloned, not one another checkout started meanwhile', async () => {
  mac.beforeClone = (name) => {
    if (name === 'handspike-rig-macos') {
      mac.vms.set(name, { address: '192.0.2.99', running: true });
    }
  };

  await expect(up({ stateDir }, deps)).rejects.toThrow(/already exists/);
  expect([...mac.vms.keys()]).toEqual(['handspike-rig-macos']);
  expect(mac.vms.get('handspike-rig-macos')?.address).toBe('192.0.2.99');
  expect(existsSync(join(stateDir, 'handspike-rig-linux.password'))).toBe(false);
});

test('an unreadable rig.json names rig:down, for up and for status', async () => {
  writeFileSync(join(stateDir, 'rig.json'), '{');

  await expect(up({ stateDir }, deps)).rejects.toThrow(/not valid JSON.*rig:down/);
  await expect(status({ stateDir }, deps)).rejects.toThrow(/not valid JSON.*rig:down/);
  expect(await down({ stateDir }, deps)).toEqual({ removed: [] });
  expect(existsSync(join(stateDir, 'rig.json'))).toBe(false);
});

describe('status', () => {
  test('returns null when there is no rig', async () => {
    expect(await status({ stateDir }, deps)).toBeNull();
  });

  test('throws when a recorded test machine is gone', async () => {
    await up({ stateDir }, deps);
    mac.vms.delete('handspike-rig-macos');

    await expect(status({ stateDir }, deps)).rejects.toThrow(/does not match.*rig:down/);
  });

  test('throws when test machines run but the state directory records none', async () => {
    mac.vms.set('handspike-rig-linux', { address: '192.0.2.99', running: true });

    await expect(status({ stateDir }, deps)).rejects.toThrow(/records no rig.*rig:down/);
  });

  test('throws when a test machine has a new address', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    const vm = mac.vms.get('handspike-rig-linux');
    if (vm) {
      vm.address = '192.0.2.200';
    }

    await expect(status({ stateDir }, deps)).rejects.toThrow(/no longer at/);
  });
});

describe('down', () => {
  test('removes every test machine and the files the rig wrote, and nothing else', async () => {
    await up({ stateDir }, deps);
    mac.vms.set('handspike-rig-linux-stray', { address: '192.0.2.98', running: false });
    mac.vms.set('other-project-vm', { address: '192.0.2.97', running: true });
    writeFileSync(join(stateDir, 'notes.txt'), 'kept');

    const { removed } = await down({ stateDir }, deps);

    expect(removed.toSorted()).toEqual([
      'handspike-rig-linux',
      'handspike-rig-linux-stray',
      'handspike-rig-macos',
    ]);
    expect([...mac.vms.keys()]).toEqual(['other-project-vm']);
    expect(readFileSync(join(stateDir, 'notes.txt'), 'utf8')).toBe('kept');
    expect(existsSync(join(stateDir, 'rig.json'))).toBe(false);
    expect(existsSync(join(stateDir, 'handspike-rig-linux.password'))).toBe(false);
  });

  test('succeeds when there is nothing to remove', async () => {
    expect(await down({ stateDir }, deps)).toEqual({ removed: [] });
  });

  test('lets the next up start a fresh rig', async () => {
    await up({ stateDir }, deps);
    await down({ stateDir }, deps);
    const rig = await up({ stateDir }, deps);
    expect(rig.machines).toHaveLength(2);
  });
});
