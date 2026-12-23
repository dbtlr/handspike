import { strictEqual } from 'node:assert';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

import { healthPath } from '@handspike/api/paths.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { scratchRoot } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import { z } from 'zod';

import Package from '../../package.json' with { type: 'json' };
import { hubAccount } from '../adoption/declaration.js';
import { hubKeyComment } from '../adoption/hub-key.js';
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

/**
 * Builds of the programs for the rig's targets, each made once, in a scratch folder removed by
 * `remove`. The Agent's and the CLI's are laid out as the Hub's builds folder holds them
 * (`<version>/handspike-agent-<target>`, `<version>/handspike-<target>`), so `folder` is a builds
 * folder a Hub at `version` reads. Each is a release build, which names its build target, so the
 * Agent's update call knows its own.
 */
export type RigBuilds = {
  /** The program, the Agent unless named, built for the target, made on the first call. */
  build: (target: BuildTarget, program?: RigProgram) => Promise<string>;
  /** The builds folder that holds the Agent's and the CLI's builds. */
  folder: () => string;
  /** The version the programs are built at. */
  readonly version: string;
  /** Removes the builds; call it after the file's tests. */
  remove: () => void;
};

/** The release repository the rig's builds name: a placeholder, since they are never published. */
const rigRepository = 'example/handspike';

// A build's file name: the Agent's and the CLI's as the Hub's builds folder names them.
const buildPrefix: Record<RigProgram, string> = {
  agent: 'handspike-agent',
  cli: 'handspike',
  hub: 'handspike-hub',
};
const buildFile = (program: RigProgram, target: BuildTarget): string =>
  `${buildPrefix[program]}-${target}`;

/**
 * Copies a program's package into `root`, at `version`, with its own `node_modules`, so that it
 * builds as that version: the programs read their version from their `package.json`.
 */
function packageAt(root: string, program: RigProgram, version: string): string {
  const from = join(workspace, programPackages[program]);
  const to = join(root, programPackages[program]);
  mkdirSync(to, { recursive: true });
  cpSync(join(from, 'src'), join(to, 'src'), { recursive: true });
  // The CLI carries the skills it installs, and its build reads them from the package.
  if (existsSync(join(from, 'skills'))) {
    cpSync(join(from, 'skills'), join(to, 'skills'), { recursive: true });
  }
  cpSync(join(from, 'tsconfig.json'), join(to, 'tsconfig.json'));
  cpSync(join(workspace, 'tsconfig.base.json'), join(root, 'tsconfig.base.json'));
  const text = readFileSync(join(from, 'package.json'), 'utf8');
  const manifest = z.looseObject({}).parse(JSON.parse(text));
  writeFileSync(join(to, 'package.json'), JSON.stringify({ ...manifest, version }, null, 2));
  if (!existsSync(join(to, 'node_modules'))) {
    symlinkSync(join(from, 'node_modules'), join(to, 'node_modules'));
  }
  return to;
}

/**
 * Program builds for a test file, each made with `loom build --release` from the program's
 * package, at the checkout's version unless `version` names another, which builds from a copy of
 * the package at that version.
 */
export function rigBuilds(version: string = Package.version): RigBuilds {
  let made: string | undefined;
  // The scratch folder, made on first use, so a file whose rig tests are skipped leaves none.
  const folder = (): string => {
    if (made === undefined) {
      mkdirSync(scratchRoot, { recursive: true });
      made = mkdtempSync(join(scratchRoot, 'ssh-rig-build-'));
    }
    return made;
  };
  const built = new Map<string, Promise<string>>();
  const make = async (target: BuildTarget, program: RigProgram): Promise<string> => {
    const out = join(folder(), program === 'hub' ? 'hub' : version, buildFile(program, target));
    const cwd =
      version === Package.version
        ? join(workspace, programPackages[program])
        : packageAt(join(folder(), 'packages'), program, version);
    const answer = await processHandle().spawn(
      'bunx',
      [
        'loom',
        'build',
        '--release',
        '--repository',
        rigRepository,
        '--target',
        `bun-${target}`,
        '--out',
        out,
      ],
      { cwd, env: { ...process.env } },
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
    folder,
    remove: () => {
      if (made !== undefined) {
        rmSync(made, { force: true, recursive: true });
      }
    },
    version,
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
 * the Agent built at the version of `builds` for its target, which the far executor must answer
 * with. Its OpenSSH folder and known-hosts file go
 * in `folder`, a scratch folder of the test's. `copy` picks the executor's copy as `SshConnect`
 * takes it: root's unless named, which installs root's copy on the machine; `login` leaves root's
 * copy as it is and acts only as the login account.
 */
export async function openRigShell({
  builds,
  copy,
  folder,
  rig,
}: {
  builds: RigBuilds;
  copy?: 'root' | 'login';
  folder: string;
  rig: RigMachine;
}): Promise<RigShell> {
  const target = rigTarget(rig);
  const build = await builds.build(target);
  const connectionFolder = join(folder, `probe-${String(Date.now())}`);
  const connection = await sshConnect(rigHost(folder))(machineOf(rig), loginOf(rig), {
    build: (asked) => (asked === target ? build : undefined),
    ...(copy === undefined ? {} : { copy }),
    folder: connectionFolder,
    knownHostsFile: join(folder, 'probe_known_hosts'),
    version: builds.version,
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

/**
 * Runs `script` with `/bin/sh` on the machine as `as`, over a connection of its own, through the
 * executor's copy `copy` picks (`openRigShell`).
 */
export async function onRigMachine(
  rig: RigMachine,
  { builds, copy, folder }: { builds: RigBuilds; copy?: 'root' | 'login'; folder: string },
  as: 'root' | 'login',
  script: string,
): Promise<RigScriptResult> {
  const shell = await openRigShell({
    builds,
    folder,
    rig,
    ...(copy === undefined ? {} : { copy }),
  });
  try {
    return await shell.run(as, script);
  } finally {
    await shell.close();
  }
}

/**
 * Whether the Agent answers its health call on the machine's own loopback address at `port`. The
 * Agent's listener takes only a loopback address, so nothing off the machine reaches it:
 * the call is made on the machine, through `tart exec`, its console, which logs no account in, so
 * it never starts a session, nor the Agent with it. Bash's `/dev/tcp` sends the request, since both
 * rig machines ship bash and neither is sure to ship an HTTP client.
 */
export async function rigAgentAnswers(rig: RigMachine, port = 7421): Promise<boolean> {
  const request = `GET ${healthPath} HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\nConnection: close\\r\\n\\r\\n`;
  const asked = Bun.spawn(
    [
      'tart',
      'exec',
      rig.name,
      '/bin/bash',
      '-c',
      `exec 3<>/dev/tcp/127.0.0.1/${String(port)} || exit 1; printf '${request}' >&3; head -n 1 <&3`,
    ],
    { stderr: 'ignore', stdin: 'ignore', stdout: 'pipe', timeout: 30_000 },
  );
  const [code, stdout] = await Promise.all([asked.exited, new Response(asked.stdout).text()]);
  return code === 0 && /^HTTP\/1\.[01] 200 /u.test(stdout);
}

/**
 * Whether a rig test that proves a whole Node adopts the machine under the server pattern.
 * On Debian it adopts the one account with no pattern, which runs the Agent as a user
 * unit the account lingers for, so the default arrangement reports unattended. On macOS the rig's
 * account has no desktop session, so with no pattern its Agent waits, paired, for the account's
 * next login, by design; the unattended Agent there is the LaunchDaemon the server pattern installs.
 */
export function rigServerPattern(rig: RigMachine): boolean {
  return rig.kind === 'macos';
}

/**
 * The account and script that stop or start the Agent's service as `rigServerPattern`'s
 * arrangement installed it: on Linux the managed account's own user unit, which that account
 * controls without root; on macOS the LaunchDaemon, which only root boots.
 */
export function rigAgentService(
  rig: RigMachine,
  action: 'stop' | 'start',
): { as: 'root' | 'login'; script: string } {
  if (rig.kind === 'linux') {
    return {
      as: 'login',
      script: `XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user ${action} dev.handspike.agent.service`,
    };
  }
  return {
    as: 'root',
    script:
      action === 'stop'
        ? 'launchctl bootout system/dev.handspike.agent'
        : 'launchctl bootstrap system /Library/LaunchDaemons/dev.handspike.agent.plist',
  };
}

/**
 * The executor's copy a rig test's own connection runs: the login account's when the arrangement
 * is the one account, so the test installs nothing of root's on a Node adopted without it.
 */
export function rigShellCopy(rig: RigMachine): 'root' | 'login' {
  return rigServerPattern(rig) ? 'root' : 'login';
}

/** Only the server pattern installs the executor here. */
export const rigRootCopy = '/usr/local/libexec/handspike';

/** Close the test's connection before cleaning up through a separate one that can act as root. */
export async function closeRigNode(
  rig: RigMachine,
  shell: RigShell | undefined,
  builds: RigBuilds,
  folder: string,
  declaredPath?: string,
): Promise<void> {
  try {
    if (shell !== undefined && declaredPath !== undefined) {
      const login = await shell.executor('login');
      await login.remove(resolvePath(login, `~/${declaredPath}`));
    }
  } finally {
    try {
      await shell?.close();
    } finally {
      const cleaned = await onRigMachine(
        rig,
        { builds, folder },
        'root',
        `${rigCleanupScript(rig)}
rm /usr/local/libexec/handspike/handspike-agent && rmdir /usr/local/libexec/handspike`,
      );
      strictEqual(cleaned.code, 0, cleaned.stderr);
    }
  }
}

/**
 * A root script that removes what adoption made on the machine, under either arrangement, and the
 * CLI a test placed in the managed account's `~/.local/bin`, so the rig can be adopted again: the
 * Hub's account and root's copy of the executor's; the managed account's own copy, the Hub's key
 * line among its authorized keys, and its login-session agent with Loom's record of it. It leaves
 * the Agent service's console output on Linux, `~/.local/state/handspike-agent.log`, which each
 * run appends to.
 */
export function rigCleanupScript(rig: RigMachine): string {
  const user = rig.user;
  const common = `for home in /home/${user} /Users/${user}; do
  rm -f $home/.local/bin/handspike-agent $home/.local/bin/handspike
  rm -rf $home/.local/state/handspike-agent $home/.local/state/handspike
  rm -rf $home/.local/state/handspike-executor
  rm -f $home/Library/LaunchAgents/dev.handspike.agent.plist
  rm -rf "$home/Library/Application Support/handspike-agent"
  if [ -f $home/.ssh/authorized_keys ] && grep -q ' ${hubKeyComment}$' $home/.ssh/authorized_keys; then
    grep -v ' ${hubKeyComment}$' $home/.ssh/authorized_keys > $home/.ssh/authorized_keys.kept
    cat $home/.ssh/authorized_keys.kept > $home/.ssh/authorized_keys
    rm -f $home/.ssh/authorized_keys.kept
  fi
done`;
  return rig.kind === 'linux'
    ? `set +e
uid=$(id -u ${user})
sudo -u ${user} XDG_RUNTIME_DIR=/run/user/$uid systemctl --user disable --now dev.handspike.agent.service
sudo -u ${user} XDG_RUNTIME_DIR=/run/user/$uid systemctl --user daemon-reload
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
launchctl bootout gui/$(id -u ${user})/dev.handspike.agent
rm -f /Library/LaunchDaemons/dev.handspike.agent.plist
rm -f /private/etc/sudoers.d/${hubAccount}
dseditgroup -o edit -d ${hubAccount} -t user com.apple.access_ssh
pkill -u ${hubAccount}
dscl . -delete /Users/${hubAccount}
rm -rf /Users/${hubAccount}
${common}
true`;
}
