import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import type { CommandResult, Host, Launched, RunOptions } from './host.ts';
import { machineName } from './machines.ts';
import { down, status, up } from './rig.ts';
import type { RigDeps } from './rig.ts';

const ok = (stdout = ''): CommandResult => ({ code: 0, stderr: '', stdout });
const fail = (stderr: string): CommandResult => ({ code: 1, stderr, stdout: '' });

/** A VM in the fake's table. `serial` stands for the host keys each clone generates. */
type FakeVm = { running: boolean; address: string; serial: number; keysOverride?: string };

function hostKeyFiles(serial: number): string {
  return `ssh-ed25519 AAAA${serial} root@guest\necdsa-sha2-nistp256 BBBB${serial} root@guest\n`;
}

/** Stands in for Tart and SSH: keeps a table of VMs and answers each command from it. */
class FakeMac implements Host {
  vms = new Map<string, FakeVm>();
  /** The checkouts `git worktree list` reports; undefined makes git fail. */
  worktrees: string[] | undefined = [];
  /** Checkouts whose folder is gone, which git still lists until they are pruned. */
  prunable: string[] = [];
  /** When true, `tart delete` fails and the VM stays. */
  deleteFails = false;
  calls: { argv: string[]; options: RunOptions }[] = [];
  nextAddress = 10;
  /** When set, `tart run` exits at once with this code after writing `runLog` to its log. */
  runExitCode: number | undefined;
  runLog = '';
  /** Runs just before a clone, as another checkout's `up` would between this one's checks. */
  beforeClone: ((name: string) => void) | undefined;
  loginSucceeds = true;
  /** Runs while an SSH login is pending; returning true holds that login back a moment. */
  duringLogin: ((argv: readonly string[]) => boolean | Promise<boolean>) | undefined;
  /** Ends a VM's `tart run`, by name. */
  exits = new Map<string, (code: number) => void>();
  /** When true, `tart stop` fails as it does for a VM that stopped on its own. */
  stopFails = false;
  /** When true, `tart clone` creates its VM and then fails, as when Tart's pruning fails. */
  cloneFailsAfterCreate = false;
  /** When true, `tart set` fails, as when the Mac has no room for the disk. */
  setFails = false;
  /** How many of the next `tart set` calls with a disk fail, as when another Tart command runs. */
  lostDisks = 0;
  /** When set, the next `tart exec` ends the VM's `tart run`, as a VM that dies after booting. */
  exitOnExec: ((code: number) => void) | undefined;
  /** When true, `tart run` keeps running until the first `tart exec`. */
  exitAfterBoot = false;
  time = 0;

  run = async (argv: readonly string[], options: RunOptions = {}): Promise<CommandResult> => {
    this.calls.push({ argv: [...argv], options });
    if (argv[0] === 'ssh') {
      if ((await this.duringLogin?.(argv)) === true) {
        // Let the VM watch see the exit before this login reports back.
        await Bun.sleep(1);
      }
      return this.loginSucceeds ? ok() : { code: 255, stderr: 'Permission denied', stdout: '' };
    }

    if (argv[0] === 'git') {
      return this.worktrees === undefined
        ? fail('not a git repository')
        : ok(
            [
              ...this.worktrees.map((path) => `worktree ${path}\0HEAD 0000\0\0`),
              ...this.prunable.map(
                (path) => `worktree ${path}\0HEAD 0000\0prunable gitdir file is gone\0\0`,
              ),
            ].join(''),
          );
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
      case 'clone':
      case 'create': {
        const name = (command === 'clone' ? rest[1] : rest[0]) ?? '';
        this.beforeClone?.(name);
        if (this.vms.has(name)) {
          return fail(`VM "${name}" already exists`);
        }
        this.nextAddress += 1;
        this.vms.set(name, {
          address: `192.0.2.${this.nextAddress}`,
          running: false,
          serial: this.nextAddress,
        });
        return this.cloneFailsAfterCreate ? fail('pruning the cache failed') : ok();
      }
      case 'set': {
        if (this.setFails) {
          return fail('no space left');
        }
        if (rest.includes('--disk') && this.lostDisks > 0) {
          this.lostDisks -= 1;
          return fail('The file “disk.img” couldn’t be saved');
        }
        return vmNamed(rest[0]) ? ok() : fail('no such VM');
      }
      case 'ip': {
        const vm = vmNamed(rest[0]);
        return vm?.running ? ok(`${vm.address}\n`) : fail('no IP');
      }
      case 'exec': {
        const args = rest[0] === '-i' ? rest.slice(1) : rest;
        const vm = vmNamed(args[0]);
        if (!vm?.running) {
          return fail('VM is not running');
        }
        if (this.exitOnExec !== undefined) {
          vm.running = false;
          this.exitOnExec(1);
          this.exitOnExec = undefined;
          return fail('VM is not running');
        }
        const readsHostKeys = args.at(-1)?.includes('ssh_host_') && args[1] === 'sh';
        return ok(readsHostKeys ? (vm.keysOverride ?? hostKeyFiles(vm.serial)) : '');
      }
      case 'stop': {
        const vm = vmNamed(rest[0]);
        if (!vm) {
          return fail('no such VM');
        }
        if (this.stopFails) {
          vm.running = false;
          return fail('VM is not running');
        }
        vm.running = false;
        return ok();
      }
      case 'delete': {
        if (this.deleteFails) {
          return fail('the disk is busy');
        }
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
    // A VM that keeps running: its exit resolves only when a test ends it.
    const exit = Promise.withResolvers<number>();
    this.exits.set(argv[2] ?? '', exit.resolve);
    if (this.exitAfterBoot) {
      this.exitOnExec = exit.resolve;
    }
    return { exited: exit.promise };
  };

  sleep = async (ms: number): Promise<void> => {
    this.time += ms;
  };

  now = (): number => this.time;

  commandLines(): string[] {
    return this.calls.map((call) => call.argv.join(' '));
  }
}

/** Another checkout of the repository, and the names of the test machines its rig has. */
const otherCheckout = '/other checkout';
const otherStateDir = `${otherCheckout}/.scratch/test-rig`;
const otherLinux = machineName('linux', otherStateDir);
const otherMacos = machineName('macos', otherStateDir);

let stateDir: string;
let linuxName: string;
let macosName: string;
let mac: FakeMac;
let deps: RigDeps;

function addVm(name: string, running = true): void {
  mac.vms.set(name, { address: '192.0.2.99', running, serial: 99 });
}

/** The message a call fails with, for a test that says what it must not hold as well. */
async function failureOf(call: Promise<unknown>): Promise<string> {
  try {
    await call;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('the call succeeded');
}

beforeEach(() => {
  stateDir = makeScratchDirectory('test-rig-unit');
  linuxName = machineName('linux', stateDir);
  macosName = machineName('macos', stateDir);
  mac = new FakeMac();
  let count = 0;
  deps = {
    generatePassword: () => {
      count += 1;
      return `secret-${count}`;
    },
    host: mac,
    prepareCloudImage: async () => ({ disk: '/cache/disk.img', seed: '/cache/seed.iso' }),
  };
});

describe('up', () => {
  test('starts both test machines and records how to reach them', async () => {
    const rig = await up({ stateDir }, deps);

    expect(rig.machines.map((machine) => machine.name)).toEqual([linuxName, macosName]);
    const [linux] = rig.machines;
    expect(linux).toMatchObject({ kind: 'linux', port: 22, user: 'user' });
    expect(linux?.address).toMatch(/^192\.0\.2\.\d+$/);
    expect(linux?.hostKeys).toEqual(['ssh-ed25519 AAAA11', 'ecdsa-sha2-nistp256 BBBB11']);
    expect(readFileSync(join(stateDir, 'known_hosts'), 'utf8')).toContain(
      `${linux?.address} ssh-ed25519 AAAA11\n`,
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
    expect(launched).toEqual([`tart run ${linuxName} --no-graphics --no-clipboard`]);
  });

  test('starts Ubuntu from its prepared disk, with the seed as a read-only disc', async () => {
    const ubuntuName = machineName('ubuntu', stateDir);
    const launched: string[] = [];
    const launch = mac.launch;
    mac.launch = (argv, logFile) => {
      launched.push(argv.join(' '));
      return launch(argv, logFile);
    };

    const rig = await up({ only: ['ubuntu'], stateDir }, deps);

    expect(rig.machines).toMatchObject([{ kind: 'ubuntu', name: ubuntuName, user: 'user' }]);
    expect(mac.commandLines()).toContain(`tart create ${ubuntuName} --linux --disk-size 20`);
    expect(mac.commandLines().some((line) => line.startsWith('tart clone'))).toBe(false);
    expect(mac.commandLines()).toContain(
      `tart set ${ubuntuName} --cpu 2 --memory 2048 --disk /cache/disk.img`,
    );
    expect(launched).toEqual([
      `tart run ${ubuntuName} --no-graphics --no-clipboard --disk=/cache/seed.iso:ro`,
    ]);
    expect(await status({ stateDir }, deps)).toEqual(rig);
    expect(await down({ stateDir }, deps)).toEqual({ removed: [ubuntuName] });
  });

  test('puts the disk in again when another Tart command deleted the copy', async () => {
    mac.lostDisks = 3;
    const rig = await up({ only: ['ubuntu'], stateDir }, deps);
    expect(rig.machines).toHaveLength(1);
    expect(mac.calls.filter(({ argv }) => argv[1] === 'set')).toHaveLength(4);
  });

  test('a failed up removes an Ubuntu VM that never got its disk', async () => {
    mac.setFails = true;

    await expect(up({ only: ['ubuntu'], stateDir }, deps)).rejects.toThrow('no space left');
    expect(mac.vms.size).toBe(0);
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
    expect([...mac.vms.keys()]).toEqual([linuxName]);
  });

  test('refuses while a test machine of its own exists, and names rig:down', async () => {
    addVm(macosName);

    await expect(up({ stateDir }, deps)).rejects.toThrow(/already exists.*rig:down/);
    expect(mac.commandLines().some((line) => line.startsWith('tart clone'))).toBe(false);
    expect(mac.vms.has(macosName)).toBe(true);
  });

  test('refuses while another checkout has a rig, names that checkout, and says to wait', async () => {
    addVm(otherLinux);
    mac.worktrees = ['/repo', otherCheckout];

    const message = await failureOf(up({ stateDir }, deps));

    expect(message).toContain(`${otherLinux} (started from ${otherCheckout})`);
    expect(message).toContain('Wait');
    expect(message).not.toMatch(/rig:down|--guest/);
    expect([...mac.vms.keys()]).toEqual([otherLinux]);
    expect(mac.commandLines().some((line) => line.startsWith('tart clone'))).toBe(false);
  });

  test('says that the owner is unknown when its checkout was deleted without telling git', async () => {
    addVm(otherLinux);
    mac.worktrees = ['/repo'];
    mac.prunable = [otherCheckout];

    const message = await failureOf(up({ stateDir }, deps));

    expect(message).toContain(`${otherLinux} (owner unknown)`);
    expect(message).not.toContain(otherCheckout);
  });

  test('says that the owner is unknown when no checkout matches or git fails', async () => {
    addVm(otherLinux);
    mac.worktrees = ['/repo'];
    const unmatched = await failureOf(up({ stateDir }, deps));
    mac.worktrees = undefined;
    const withoutGit = await failureOf(up({ stateDir }, deps));

    for (const message of [unmatched, withoutGit]) {
      expect(message).toContain(`${otherLinux} (owner unknown)`);
      expect(message).toMatch(/may be a running test/);
      expect(message).not.toMatch(/rig:down|--guest/);
    }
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
      `${linuxName} did not accept a password login`,
    );
    expect(mac.vms.size).toBe(0);
  });
});

test('a failed up leaves the test machines another checkout started meanwhile', async () => {
  mac.beforeClone = () => addVm(otherLinux);
  mac.loginSucceeds = false;

  const message = await failureOf(up({ only: ['linux'], stateDir }, deps));

  expect(message).toContain('did not accept a password login');
  expect(message).not.toMatch(/rig:down/);
  expect([...mac.vms.keys()]).toEqual([otherLinux]);
});

test('a failed up removes only the VMs it cloned, not one an overlapping up of the same checkout did', async () => {
  mac.beforeClone = (name) => {
    if (name === macosName) {
      mac.vms.set(name, { address: '192.0.2.99', running: true, serial: 99 });
    }
  };

  await expect(up({ stateDir }, deps)).rejects.toThrow(/already exists/);
  expect([...mac.vms.keys()]).toEqual([macosName]);
  expect(mac.vms.get(macosName)?.address).toBe('192.0.2.99');
  expect(existsSync(join(stateDir, `${linuxName}.password`))).toBe(false);
});

test('an unreadable rig.json names rig:down, for up and for status', async () => {
  writeFileSync(join(stateDir, 'rig.json'), '{');

  await expect(up({ stateDir }, deps)).rejects.toThrow(/not valid JSON.*rig:down/);
  await expect(status({ stateDir }, deps)).rejects.toThrow(/not valid JSON.*rig:down/);
  expect(await down({ stateDir }, deps)).toEqual({ removed: [] });
  expect(existsSync(join(stateDir, 'rig.json'))).toBe(false);
});

test('a VM that dies after booting fails up at once, and nothing keeps polling it', async () => {
  mac.exitAfterBoot = true;
  mac.runLog = 'The number of VMs exceeds the system limit\n';

  await expect(up({ only: ['linux'], stateDir }, deps)).rejects.toThrow(/exited with code 1/);
  const execsAtFailure = mac.commandLines().filter((line) => line.startsWith('tart exec')).length;
  // The first exec ends the VM; a retry that kept going would poll it for two minutes.
  expect(execsAtFailure).toBeLessThanOrEqual(2);
  await Bun.sleep(20);

  expect(mac.commandLines().filter((line) => line.startsWith('tart exec'))).toHaveLength(
    execsAtFailure,
  );
  expect(mac.vms.size).toBe(0);
  // Every Tart command that waits on the VM carries the signal that its exit aborts.
  const waits = mac.calls.filter(
    ({ argv }) => argv[1] === 'exec' || (argv[1] === 'ip' && argv.includes('--wait')),
  );
  expect(waits.length).toBeGreaterThan(0);
  expect(waits.every(({ options }) => options.signal?.aborted === true)).toBe(true);
});

test('a VM that dies while its login is pending fails up, even if the login then succeeds', async () => {
  mac.duringLogin = () => {
    writeFileSync(join(stateDir, `${linuxName}.log`), 'guest kernel panic\n');
    mac.exits.get(linuxName)?.(1);
    return true;
  };

  await expect(up({ only: ['linux'], stateDir }, deps)).rejects.toThrow(
    /exited with code 1: guest kernel panic/,
  );
  // Every command that waits on the VM, setup and the login included, carries its signal.
  const waits = mac.calls.filter(({ argv }) => argv[1] === 'exec' || argv[0] === 'ssh');
  expect(waits.some(({ argv }) => argv.includes('-i'))).toBe(true);
  expect(waits.every(({ options }) => options.signal !== undefined)).toBe(true);
  // The login's signal is the VM's own, so its exit kills a login still in flight.
  const logins = waits.filter(({ argv }) => argv[0] === 'ssh');
  expect(logins.length).toBeGreaterThan(0);
  expect(logins.every(({ options }) => options.signal?.aborted === true)).toBe(true);
  expect(mac.vms.size).toBe(0);
});

test('a VM that dies after its login, while the other login is pending, fails up', async () => {
  mac.duringLogin = async (argv) => {
    const macos = mac.vms.get(macosName);
    if (macos && argv.at(-2)?.endsWith(`@${macos.address}`)) {
      // By now the Linux login has succeeded; its VM ends while this one is still pending.
      await Bun.sleep(5);
      mac.exits.get(linuxName)?.(1);
      return true;
    }
    return false;
  };

  await expect(up({ stateDir }, deps)).rejects.toThrow(`tart run ${linuxName} exited`);
  expect(mac.vms.size).toBe(0);
});

test('up refuses a state directory with a double quote or a backslash in its path', async () => {
  await expect(up({ stateDir: join(stateDir, 'a"b') }, deps)).rejects.toThrow(/double quote/);
  await expect(up({ stateDir: join(stateDir, String.raw`a\b`) }, deps)).rejects.toThrow(
    /backslash/,
  );
  expect(mac.calls).toHaveLength(0);
});

test('a failed up names a test machine it leaves behind, and rig:down', async () => {
  mac.cloneFailsAfterCreate = true;

  await expect(up({ only: ['linux'], stateDir }, deps)).rejects.toThrow(
    new RegExp(`pruning the cache failed\\. Test machines remain \\(${linuxName}\\)\\..*rig:down`),
  );
});

test('up records rig.json only after every login succeeds, so status never sees a half-ready rig', async () => {
  const seen: { knownHosts: boolean; record: boolean }[] = [];
  mac.duringLogin = () => {
    seen.push({
      knownHosts: existsSync(join(stateDir, 'known_hosts')),
      record: existsSync(join(stateDir, 'rig.json')),
    });
    return false;
  };

  await up({ only: ['linux'], stateDir }, deps);
  expect(seen).toEqual([{ knownHosts: true, record: false }]);
  expect(existsSync(join(stateDir, 'rig.json'))).toBe(true);
});

describe('status', () => {
  test('says to wait when only another checkout has a rig', async () => {
    addVm(otherLinux);
    mac.worktrees = [otherCheckout];

    const message = await failureOf(status({ stateDir }, deps));

    expect(message).toContain(`${otherLinux} (started from ${otherCheckout})`);
    expect(message).not.toMatch(/rig:down|--guest/);
  });

  test('returns its own rig while another checkout has one too', async () => {
    const rig = await up({ stateDir }, deps);
    addVm(otherLinux);

    expect(await status({ stateDir }, deps)).toEqual(rig);
  });

  test('returns null when there is no rig', async () => {
    expect(await status({ stateDir }, deps)).toBeNull();
  });

  test('throws when a recorded test machine is gone', async () => {
    await up({ stateDir }, deps);
    mac.vms.delete(macosName);

    await expect(status({ stateDir }, deps)).rejects.toThrow(/does not match.*rig:down/);
  });

  test('throws when test machines run but the state directory records none', async () => {
    mac.vms.set(linuxName, { address: '192.0.2.99', running: true, serial: 99 });

    await expect(status({ stateDir }, deps)).rejects.toThrow(/records no rig.*rig:down/);
  });

  test('throws when a test machine has a new address', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    const vm = mac.vms.get(linuxName);
    if (vm) {
      vm.address = '192.0.2.200';
    }

    await expect(status({ stateDir }, deps)).rejects.toThrow(/no longer at/);
  });
});

test('status throws when a later start replaced a test machine at the same address', async () => {
  await up({ only: ['linux'], stateDir }, deps);
  const replaced = mac.vms.get(linuxName);
  if (replaced) {
    replaced.serial = 500;
  }

  await expect(status({ stateDir }, deps)).rejects.toThrow(/host keys changed.*rig:down/);
});

test('status throws when a test machine has a host key more or fewer than the record', async () => {
  await up({ only: ['linux'], stateDir }, deps);
  const vm = mac.vms.get(linuxName);
  if (!vm) {
    throw new Error('the fake has no linux VM');
  }

  vm.keysOverride = `${hostKeyFiles(vm.serial)}ssh-rsa CCCC1 root@guest\n`;
  await expect(status({ stateDir }, deps)).rejects.toThrow(/host keys changed/);
  vm.keysOverride = `ssh-ed25519 AAAA${vm.serial} root@guest\n`;
  await expect(status({ stateDir }, deps)).rejects.toThrow(/host keys changed/);
});

test('status throws when a stopped test machine is not in the record', async () => {
  await up({ only: ['linux'], stateDir }, deps);
  mac.vms.set(macosName, { address: '192.0.2.98', running: false, serial: 98 });

  await expect(status({ stateDir }, deps)).rejects.toThrow(/does not match/);
});

describe('down', () => {
  test('removes its own test machines and the files the rig wrote, and nothing else', async () => {
    await up({ stateDir }, deps);
    addVm(otherLinux);
    addVm('other-project-vm');
    writeFileSync(join(stateDir, 'notes.txt'), 'kept');

    const { removed } = await down({ stateDir }, deps);

    expect(removed.toSorted()).toEqual([linuxName, macosName]);
    expect([...mac.vms.keys()]).toEqual([otherLinux, 'other-project-vm']);
    expect(readdirSync(stateDir)).toEqual(['notes.txt']);
  });

  test('two checkouts cannot remove each other’s test machines', async () => {
    const second = makeScratchDirectory('test-rig-unit-second');
    await up({ stateDir }, deps);

    await expect(up({ stateDir: second }, deps)).rejects.toThrow(/Wait/);
    await expect(down({ stateDir: second }, deps)).rejects.toThrow(linuxName);
    expect([...mac.vms.keys()].toSorted()).toEqual([linuxName, macosName]);
    expect(await status({ stateDir }, deps)).not.toBeNull();

    await down({ stateDir }, deps);
    await up({ stateDir: second }, deps);
    await expect(down({ stateDir }, deps)).rejects.toThrow(machineName('linux', second));
    expect(mac.vms.size).toBe(2);
  });

  test('fails when only another checkout has a rig, and names that checkout', async () => {
    addVm(otherLinux);
    addVm(otherMacos, false);
    mac.worktrees = [otherCheckout];

    const message = await failureOf(down({ stateDir }, deps));

    expect(message).toContain(`${otherLinux} (started from ${otherCheckout})`);
    expect(message).toContain(`${otherMacos} (started from ${otherCheckout})`);
    expect(message).not.toContain('--guest');
    expect([...mac.vms.keys()]).toEqual([otherLinux, otherMacos]);
  });

  test.each([
    ['missing', undefined],
    ['unreadable', '{'],
  ])('removes its own test machines when rig.json is %s', async (_case, content) => {
    await up({ stateDir }, deps);
    rmSync(join(stateDir, 'rig.json'));
    if (content !== undefined) {
      writeFileSync(join(stateDir, 'rig.json'), content);
    }

    const { removed } = await down({ stateDir }, deps);

    expect(removed.toSorted()).toEqual([linuxName, macosName]);
    expect(mac.vms.size).toBe(0);
    expect(existsSync(stateDir)).toBe(false);
  });

  test('clears state its own rig left behind while another checkout has a rig', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    mac.vms.clear();
    addVm(otherLinux);

    expect(await down({ stateDir }, deps)).toEqual({ removed: [] });
    expect(existsSync(stateDir)).toBe(false);
    expect([...mac.vms.keys()]).toEqual([otherLinux]);
  });

  // A rig from before names had an owner, and one whose checkout was moved or copied. Other
  // checkouts can have a test machine of the recorded name, so the record proves nothing.
  test.each(['handspike-rig-linux', otherLinux])(
    'keeps the state and fails when rig.json names %s, which is not its own by name',
    async (recorded) => {
      await up({ only: ['linux'], stateDir }, deps);
      const record = join(stateDir, 'rig.json');
      writeFileSync(record, readFileSync(record, 'utf8').replaceAll(linuxName, recorded));
      mac.vms.clear();
      addVm(recorded);
      const files = readdirSync(stateDir);

      const message = await failureOf(down({ stateDir }, deps));

      expect(message).toContain(recorded);
      expect(message).toContain('Remove an abandoned test machine');
      expect(message).not.toContain('--guest');
      expect([...mac.vms.keys()]).toEqual([recorded]);
      expect(readdirSync(stateDir)).toEqual(files);

      mac.vms.clear();
      expect(await down({ stateDir }, deps)).toEqual({ removed: [] });
      expect(existsSync(stateDir)).toBe(false);
    },
  );

  test('keeps the state when a test machine cannot be removed, so that down can run again', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    mac.deleteFails = true;

    await expect(down({ stateDir }, deps)).rejects.toThrow(/the disk is busy/);
    expect(existsSync(join(stateDir, 'rig.json'))).toBe(true);

    mac.deleteFails = false;
    expect(await down({ stateDir }, deps)).toEqual({ removed: [linuxName] });
  });

  test('with a guest, removes exactly that test machine and keeps its own rig', async () => {
    const rig = await up({ stateDir }, deps);
    addVm(otherLinux);
    addVm(otherMacos, false);

    expect(await down({ guest: otherLinux, stateDir }, deps)).toEqual({ removed: [otherLinux] });
    expect([...mac.vms.keys()].toSorted()).toEqual([linuxName, macosName, otherMacos].toSorted());
    expect(await status({ stateDir }, deps)).toEqual(rig);
  });

  test('with a guest, refuses a name outside the rig prefix and one that does not exist', async () => {
    addVm('other-project-vm');
    addVm(otherLinux);

    await expect(down({ guest: 'other-project-vm', stateDir }, deps)).rejects.toThrow(
      /not a test machine/,
    );
    await expect(down({ guest: otherMacos, stateDir }, deps)).rejects.toThrow(/does not exist/);
    // A prefix of a real name must not select it.
    await expect(down({ guest: 'handspike-rig-linux', stateDir }, deps)).rejects.toThrow(
      /does not exist/,
    );
    expect([...mac.vms.keys()]).toEqual(['other-project-vm', otherLinux]);
  });

  test('deletes a test machine that stopped on its own since the listing', async () => {
    await up({ only: ['linux'], stateDir }, deps);
    mac.stopFails = true;

    expect(await down({ stateDir }, deps)).toEqual({ removed: [linuxName] });
    expect(mac.vms.size).toBe(0);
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
