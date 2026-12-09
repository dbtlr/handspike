import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Executor } from '@handspike/engine/executor/executor.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import { hubAccount } from '../adoption/declaration.js';
import { sshConnect } from './connect.js';
import type { BuildTarget, SshLogin, SshMachine } from './connection.js';
import type { SshHost } from './transport.js';

// Test support: the test rig's machines (packages/test-rig), which must already run. A rig test
// never starts, stops, or removes one. It runs only when asked, with HANDSPIKE_RIG=1, and reads
// the rig's state folder from HANDSPIKE_RIG_STATE. Set HANDSPIKE_RIG only for this package's rig
// tests: packages/test-rig reads it too, to start a rig of its own.

/** Whether the rig tests run. */
export const rigEnabled = process.env.HANDSPIKE_RIG === '1';

/** A machine of the rig, as its `rig.json` lists it. */
export type RigMachine = {
  name: string;
  address: string;
  hostKeys: string[];
  kind: 'linux' | 'macos';
  passwordFile: string;
  port: number;
  user: string;
};

function isRigMachine(value: unknown): value is RigMachine {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    'address' in value &&
    typeof value.address === 'string' &&
    'hostKeys' in value &&
    Array.isArray(value.hostKeys) &&
    value.hostKeys.every((key) => typeof key === 'string') &&
    'kind' in value &&
    (value.kind === 'linux' || value.kind === 'macos') &&
    'passwordFile' in value &&
    typeof value.passwordFile === 'string' &&
    'port' in value &&
    typeof value.port === 'number' &&
    'user' in value &&
    typeof value.user === 'string'
  );
}

/** The kinds of machine the rig can run. */
export const rigKinds = ['linux', 'macos'] as const;

/**
 * The rig's machine of a kind, from its state folder, or undefined when the rig runs none of that
 * kind or the rig tests do not run.
 */
export function rigMachine(kind: RigMachine['kind']): RigMachine | undefined {
  if (!rigEnabled) {
    return undefined;
  }
  const stateFolder = process.env.HANDSPIKE_RIG_STATE ?? '';
  const rig: unknown = JSON.parse(readFileSync(join(stateFolder, 'rig.json'), 'utf8'));
  const machines: unknown[] =
    typeof rig === 'object' && rig !== null && 'machines' in rig && Array.isArray(rig.machines)
      ? rig.machines
      : [];
  return machines.find(
    (machine): machine is RigMachine => isRigMachine(machine) && machine.kind === kind,
  );
}

/** The build target of a rig machine: the rig runs on Apple silicon. */
export function rigTarget(machine: RigMachine): BuildTarget {
  return machine.kind === 'linux' ? 'linux-arm64' : 'darwin-arm64';
}

const workspace = resolve(import.meta.dirname, '../../../..');

/** A program the rig tests build from the checkout: the Agent, the Hub, or the CLI. */
export type RigProgram = 'agent' | 'hub' | 'cli';

/** Each program's package, which `loom build` runs in. */
const programPackages: Record<RigProgram, string> = {
  agent: 'apps/agent',
  cli: 'apps/handspike',
  hub: 'apps/hub',
};

/** Builds of the programs for the rig's targets, each made once, in a scratch folder removed by `remove`. */
export type RigBuilds = {
  /** The program, the Agent unless named, built for the target, made on the first call. */
  build: (target: BuildTarget, program?: RigProgram) => Promise<string>;
  /** Removes the builds; call it after the file's tests. */
  remove: () => void;
};

/** Program builds for a test file, each made with `loom build` from the program's package. */
export function rigBuilds(): RigBuilds {
  let folder: string | undefined;
  const built = new Map<string, Promise<string>>();
  const make = async (target: BuildTarget, program: RigProgram): Promise<string> => {
    if (folder === undefined) {
      mkdirSync(scratchRoot, { recursive: true });
      folder = mkdtempSync(join(scratchRoot, 'ssh-rig-build-'));
    }
    const out = join(folder, `handspike-${program}-${target}`);
    const answer = await processHandle().spawn(
      'bunx',
      ['loom', 'build', '--target', `bun-${target}`, '--out', out],
      { cwd: join(workspace, programPackages[program]), env: { ...process.env } },
    ).exited;
    if (answer.kind !== 'exited' || answer.code !== 0 || !existsSync(out)) {
      throw new Error(
        `The ${program} build for ${target} failed: ${answer.kind === 'exited' ? answer.stderr.text : answer.kind}`,
      );
    }
    return out;
  };
  return {
    build: async (target, program = 'agent') => {
      const key = `${program}:${target}`;
      let found = built.get(key);
      if (found === undefined) {
        found = make(target, program);
        built.set(key, found);
      }
      return found;
    },
    remove: () => {
      if (folder !== undefined) {
        rmSync(folder, { force: true, recursive: true });
      }
    },
  };
}

/** The part of Loom's host the transport reads, with a fixed PATH, working in `cwd`. */
export function rigHost(cwd: string): SshHost {
  const handle = processHandle();
  const env = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
  return {
    cwd,
    env,
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? cwd,
        env: options?.env ?? env,
      }),
  };
}

export function machineOf(rig: RigMachine, hostKeys: readonly string[] = rig.hostKeys): SshMachine {
  return { hostKeys, identity: rig.address, port: rig.port };
}

export function loginOf(rig: RigMachine): SshLogin & { password: string } {
  return { account: rig.user, password: readFileSync(rig.passwordFile, 'utf8').trim() };
}

/** The Mac's address on the rig's network, where a Hub serves to the rig: Tart's gateway, `.1` of the machine's /24. */
export function rigGateway(rig: RigMachine): string {
  return `${rig.address.split('.').slice(0, 3).join('.')}.1`;
}

/** How a script run on a rig machine ended. */
export type RigScriptResult = { code: number; stdout: string; stderr: string };

/** A connection to a rig machine through its bootstrap login, open until `close`. */
export type RigShell = {
  /** An executor acting as `as`, opened on the first call for each account. */
  executor: (as: 'root' | 'login') => Promise<Executor>;
  /** Runs `script` with `/bin/sh` as `as`, and answers how it ended. */
  run: (as: 'root' | 'login', script: string) => Promise<RigScriptResult>;
  close: () => Promise<void>;
};

/**
 * Opens a connection to the machine with its bootstrap login, through the Hub's SSH executor, with
 * the Agent built at the Hub's version for its target. Its OpenSSH folder and known-hosts file go
 * in `folder`, a scratch folder of the test's.
 */
export async function openRigShell({
  builds,
  folder,
  rig,
}: {
  builds: RigBuilds;
  folder: string;
  rig: RigMachine;
}): Promise<RigShell> {
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const connectionFolder = join(folder, `probe-${String(Date.now())}`);
  const connection = await sshConnect(rigHost(folder))(machineOf(rig), loginOf(rig), {
    build: (asked) => (asked === target ? build : undefined),
    folder: connectionFolder,
    knownHostsFile: join(folder, 'probe_known_hosts'),
    version: Package.version,
  });
  const executors = new Map<'root' | 'login', Promise<Executor>>();
  const executor = async (as: 'root' | 'login'): Promise<Executor> => {
    let found = executors.get(as);
    if (found === undefined) {
      found = connection.executor(as);
      executors.set(as, found);
    }
    return found;
  };
  return {
    close: async () => connection.close(),
    executor,
    run: async (as, script) => {
      const ran = await (await executor(as)).run('/bin/sh', ['-c', script]);
      if (ran === undefined) {
        throw new Error('/bin/sh is not on the machine.');
      }
      return { code: ran.code, stderr: ran.stderr, stdout: ran.stdout };
    },
  };
}

/** Runs `script` with `/bin/sh` on the machine as `as`, over a connection of its own. */
export async function onRigMachine(
  rig: RigMachine,
  { builds, folder }: { builds: RigBuilds; folder: string },
  as: 'root' | 'login',
  script: string,
): Promise<RigScriptResult> {
  const shell = await openRigShell({ builds, folder, rig });
  try {
    return await shell.run(as, script);
  } finally {
    await shell.close();
  }
}

/**
 * A root script that removes what adoption made on the machine, and the CLI a test placed in the
 * managed account's `~/.local/bin`, so the rig can be adopted again. It leaves the Agent service's
 * console output on Linux, `~/.local/state/handspike-agent.log`, which each run appends to.
 */
export function rigCleanupScript(rig: RigMachine): string {
  const user = rig.user;
  const common = `for home in /home/${user} /Users/${user}; do
  rm -f $home/.local/bin/handspike-agent $home/.local/bin/handspike
  rm -rf $home/.local/state/handspike-agent $home/.local/state/handspike
done`;
  return rig.kind === 'linux'
    ? `set +e
uid=$(id -u ${user})
sudo -u ${user} XDG_RUNTIME_DIR=/run/user/$uid systemctl --user disable --now dev.handspike.agent.service
rm -f /home/${user}/.config/systemd/user/dev.handspike.agent.service
loginctl disable-linger ${user}
rm -f /etc/sudoers.d/${hubAccount}
loginctl terminate-user ${hubAccount}
pkill -KILL -u ${hubAccount}
sleep 1
userdel -r -f ${hubAccount}
${common}
true`
    : `set +e
launchctl bootout system/dev.handspike.agent
rm -f /Library/LaunchDaemons/dev.handspike.agent.plist
rm -f /private/etc/sudoers.d/${hubAccount}
dseditgroup -o edit -d ${hubAccount} -t user com.apple.access_ssh
pkill -u ${hubAccount}
dscl . -delete /Users/${hubAccount}
rm -rf /Users/${hubAccount}
${common}
true`;
}
