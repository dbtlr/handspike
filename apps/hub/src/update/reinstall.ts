import type { Database } from 'bun:sqlite';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { newRunIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity, NodeIdentity } from '@handspike/api/identity.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { readText, resolvePath } from '@handspike/engine/executor/executor.js';
import { childPath } from '@handspike/engine/executor/path.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import {
  desktopSession,
  label,
  readDaemonJob,
  readLaunchAgentJob,
  readLoomUnit,
} from '@handspike/engine/formulas/adoption/service.js';
import type { InstalledService } from '@handspike/engine/formulas/adoption/service.js';
import { mustRun } from '@handspike/engine/formulas/adoption/shared.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { isLoopbackHost, parseListen } from '@handspike/service/listen.js';

import {
  agentBinaryPath,
  agentPaths,
  cliBinaryPath,
  machineLockName,
  macosUnit,
} from '../adoption/adopt.js';
import { carryOutHubRun } from '../adoption/carry-out.js';
import type { HubRunStep } from '../adoption/carry-out.js';
import { defaultAgentPort } from '../adoption/declaration.js';
import type { HubKey } from '../adoption/hub-key.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { hubRunStore } from '../database/hub-runs.js';
import type { HubOperation } from '../database/hub-runs.js';
import { sshRoutes } from '../database/ssh-routes.js';
import type { SshRoute } from '../database/ssh-routes.js';
import { updateStore } from '../database/updates.js';
import { provesPairing } from '../network/ssh.js';
import type { SshAccount, SshConnect, SshConnection } from '../ssh/connection.js';
import { SshConnectionError } from '../ssh/errors.js';
import { knownHostsName, pinnedKeys, readKnownHosts } from '../ssh/known-hosts.js';
import type { Builds } from './builds.js';
import type { Reinstall, ReinstallResult } from './runner.js';

// Step 2: the Hub reinstalls the Agent over its own SSH key. It is the install part of
// adoption without pairing, carried out as a run the Hub carries out itself, with the
// same formulas: it puts the Agent's and the CLI's binaries at the Hub's version in place, stops the
// Agent's service, records the step's attempt with the newly placed Agent's `expect-attempt`, and
// starts the service or leaves it for the next desktop login. A machine that does not prove the Node's
// current pairing keeps its programs and its Agent as they are, since the route can lead to a machine
// that was replaced. Connecting can still place the Hub's own executor copy there.
// The binaries go in place before the service stops, so a failed copy never stops a working Agent. It keeps its own image until it stops.
// The service keeps the listen address it has: the reinstall reads it from the installed service
// file on the machine, as `service status` reads it, and names the Agent's default listen address
// when it can read none. An address that is not loopback, which the Agent refuses, becomes the
// loopback address at the same port.

/** The Agent's own default listen address, which the reinstall names when it reads none. */
export const defaultAgentListen = `127.0.0.1:${String(defaultAgentPort)}`;

/** What the reinstall needs from the Hub around it. */
export type ReinstallContext = {
  readonly database: Database;
  /** The folder of the adoption locks (`adoptionLockFolder`), which the reinstall takes too. */
  readonly adoptionLocks: string;
  readonly connect: SshConnect;
  readonly formulas: ReadonlyMap<string, Formula>;
  readonly hubKey: () => Promise<HubKey>;
  /** The Hub's known-hosts file, which holds the machine's pinned keys. */
  readonly knownHostsFile: string;
  /** A folder of the Hub's alone, in which each connection gets a folder of its own. */
  readonly connectionsFolder: string;
  readonly builds: Builds;
  /** The Hub's version, which the far `executor` command must answer with. */
  readonly version: string;
  readonly now: () => string;
};

// Where the CLI's bytes are written before `handspike.binary` copies them into place: beside it, in
// the same folder, under a name no program looks for.
const stagedCliPath = (attempt: AttemptIdentity): string =>
  childPath('~/.local/bin', `.handspike-${attempt}`);

/** The reinstall of step 2 over SSH, for the update runner. */
export function sshReinstall(context: ReinstallContext): Reinstall {
  return async (node, attempt, signal) => {
    const route = sshRoutes(context.database).get(node);
    if (route === undefined) {
      return failed(`The Hub has no SSH route to ${node}: adopt it to give it one.`);
    }
    const account = route.managedAccount;
    if (account === undefined) {
      return failed(
        `The Hub does not know which account runs the Agent on ${node}: adopt it again to record it.`,
      );
    }
    const paired = nodeCredentials(context.database).node(node);
    if (paired?.revokedAt !== undefined) {
      // The Hub starts no step that brings a revoked Node to its version.
      return failed(`${node} was revoked: the Hub reinstalls it only once it is paired again.`);
    }
    if (hubCredentials(context.database).get(node) === undefined) {
      // A Node to pair again is left out of the Hub's work, as a revoked one is.
      return failed(
        `The Hub holds no Hub credential for ${node}: it reinstalls it only once it is paired again.`,
      );
    }
    // One run at a time on a machine: the reinstall takes the locks `node adopt` takes,
    // for the Node and for its machine, so neither ends the other's run as one the Hub stopped.
    await mkdir(context.adoptionLocks, { mode: 0o700, recursive: true });
    const lock = takeExclusiveLock(join(context.adoptionLocks, `${node}.lock`));
    if (lock === undefined) {
      return failed(`An adoption of ${node} is running, so the reinstall did not start.`);
    }
    try {
      const machineLock = takeExclusiveLock(
        join(context.adoptionLocks, machineLockName(route.address, route.port)),
      );
      if (machineLock === undefined) {
        return failed(
          `An adoption of the machine at ${route.address}:${String(route.port)} is running, so the reinstall did not start.`,
        );
      }
      try {
        return await reinstallOver(context, node, attempt, signal, route, account);
      } finally {
        machineLock.release();
      }
    } finally {
      lock.release();
    }
  };
}

// Connects to the machine over the Hub's key and carries out the reinstall, under the locks.
async function reinstallOver(
  context: ReinstallContext,
  node: NodeIdentity,
  attempt: AttemptIdentity,
  signal: AbortSignal,
  route: SshRoute,
  account: string,
): Promise<ReinstallResult> {
  const hostKeys = pinnedKeys(
    await readKnownHosts(context.knownHostsFile),
    knownHostsName(route.address, route.port),
  );
  if (hostKeys.length === 0) {
    return failed(`The Hub has pinned no host key for ${node} at ${route.address}.`);
  }
  await mkdir(context.connectionsFolder, { mode: 0o700, recursive: true });
  // A Node that is one account is reached as that account, which runs only its own copy of the
  // executor; under the server pattern the Hub logs in as its own account and runs root's.
  // Adoption records which account the Hub logs in as.
  const copy = route.account === account ? 'login' : 'root';
  let connection: SshConnection;
  try {
    connection = await context.connect(
      { hostKeys, identity: route.address, port: route.port },
      { account: route.account, keyFile: (await context.hubKey()).keyFile },
      {
        build: (target) => context.builds.present('agent', target),
        copy,
        folder: join(context.connectionsFolder, crypto.randomUUID()),
        knownHostsFile: context.knownHostsFile,
        signal,
        version: context.version,
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Only a connection that never reached the machine leaves it unreached: a refused login, an
    // unpinned key, or a missing build is a failure an operator must see.
    return error instanceof SshConnectionError && message.startsWith('ssh could not connect')
      ? { detail: message, kind: 'unreached' }
      : failed(message);
  }
  try {
    if (!(await provesPairing(context.database, node, connection, account))) {
      return {
        detail: `The machine at ${route.address}:${String(route.port)} did not prove the current pairing of ${node}, so the Hub did not replace its programs or touch its Agent.`,
        kind: 'unreached',
      };
    }
    updateStore(context.database).recordTarget(node, connection.target, 'ssh', context.now());
    return await reinstallRun(context, node, attempt, connection, account);
  } finally {
    await connection.close();
  }
}

const failed = (detail: string): ReinstallResult => ({ detail, kind: 'failed' });

// The listen address the reinstall installs for one an installed unit names: the same one when the
// Agent accepts it, a loopback `<host>:<port>` with a port from 1 to 65535; the loopback address at
// the same port for another host, which a unit installed before the Agent took only a loopback
// address names and the Agent now refuses; else `defaultAgentListen`.
function reinstalledListen(value: string): string {
  let address: { hostname: string; port: number };
  try {
    address = parseListen(value);
  } catch {
    return defaultAgentListen;
  }
  if (address.port === 0) {
    return defaultAgentListen;
  }
  return isLoopbackHost(address.hostname) ? value : `127.0.0.1:${String(address.port)}`;
}

/**
 * The listen address the Agent's installed service names on the machine, read through `on` from
 * its service file as `agent.service` reads it: the systemd user unit on Linux, the LaunchDaemon or
 * the login-session agent on macOS. The loopback address at its port when it names another host,
 * and `defaultAgentListen` when the file is missing, cannot be read, or names no address the
 * service accepts.
 */
export async function installedListen(
  on: Executor,
  system: 'linux' | 'macos',
  unit: 'daemon' | 'login-session',
): Promise<string> {
  let service: InstalledService | undefined;
  try {
    if (system === 'linux') {
      const text = await readText(on, resolvePath(on, `~/.config/systemd/user/${label}.service`));
      service = text === null ? undefined : readLoomUnit(text);
    } else {
      const path =
        unit === 'daemon'
          ? childPath('/Library/LaunchDaemons', `${label}.plist`)
          : resolvePath(on, `~/Library/LaunchAgents/${label}.plist`);
      const converted = (await on.stat(path))
        ? await on.run('plutil', ['-convert', 'json', '-o', '-', path])
        : undefined;
      const read = unit === 'daemon' ? readDaemonJob : readLaunchAgentJob;
      service = converted?.code === 0 ? read(converted.stdout) : undefined;
    }
  } catch {
    service = undefined;
  }
  const listen = service?.variables.HANDSPIKE_AGENT_LISTEN;
  return listen === undefined ? defaultAgentListen : reinstalledListen(listen);
}

// Carries out the reinstall as a run the Hub carries out itself, and says how it ended.
async function reinstallRun(
  context: ReinstallContext,
  node: NodeIdentity,
  attempt: AttemptIdentity,
  connection: SshConnection,
  account: string,
): Promise<ReinstallResult> {
  const system = connection.target.startsWith('darwin-') ? 'macos' : 'linux';
  const agentBuild = await context.builds.file('agent', connection.target);
  const cliBuild = await context.builds.file('cli', connection.target);
  if (agentBuild === undefined || cliBuild === undefined) {
    return failed(
      `The Hub has no ${agentBuild === undefined ? 'Agent' : 'CLI'} build for ${connection.target} at ${context.version} in ${context.builds.folder}.`,
    );
  }
  const executors = new Map<string, Promise<Executor>>();
  const executor = (as: SshAccount): Promise<Executor> => {
    const key = typeof as === 'string' ? as : `account:${as.account}`;
    const held = executors.get(key);
    if (held !== undefined) {
      return held;
    }
    const opening = (async () => {
      try {
        return await connection.executor(as);
      } catch (error) {
        // A failed open is not kept, so a later operation can try again.
        executors.delete(key);
        throw error;
      }
    })();
    executors.set(key, opening);
    return opening;
  };
  const managed = { account };
  // Root installs and stops the LaunchDaemon only through root's copy (the server pattern); a Node
  // that is one account runs its Agent in its own login session on macOS.
  const daemon = system === 'macos' && connection.copy === 'root';
  const serviceAccount = daemon ? 'root' : account;
  const serviceExecutor = async () => executor(daemon ? 'root' : managed);
  const unit = daemon ? ('daemon' as const) : ('login-session' as const);
  const meta = (
    formula: string,
    subject: string,
    as: string,
    requires: readonly string[],
  ): HubOperation => {
    const held = context.formulas.get(formula);
    if (held === undefined) {
      throw new Error(`The Hub holds no formula ${formula}.`);
    }
    return {
      account: as,
      attended: false,
      barrier: false,
      formula,
      formulaVersion: held.version,
      login: 'hub',
      operation: `${formula}:${subject}`,
      requires,
    };
  };
  const agent = meta('handspike.binary', agentBinaryPath, account, []);
  const cli = meta('handspike.binary', cliBinaryPath, account, []);
  const stopped = meta('agent.stopped', account, serviceAccount, [agent.operation, cli.operation]);
  const expected = meta('agent.expected-attempt', attempt, account, [stopped.operation]);
  // The service starts whether or not the attempt was recorded; without the attempt the step then
  // fails at its bound. A stop that fails, or a start that fails, leaves the Agent stopped for the
  // operator.
  const service = meta('agent.service', account, serviceAccount, [stopped.operation]);
  const staged = stagedCliPath(attempt);
  // The listen address the installed service names, read before the service stops.
  let listen = defaultAgentListen;

  const steps: HubRunStep[] = [
    {
      executor: async () => executor(managed),
      inputs: async () => ({
        mode: 0o755,
        path: agentBinaryPath,
        sha256: agentBuild.sha256,
        source: connection.installed,
      }),
      meta: agent,
    },
    {
      executor: async () => executor(managed),
      inputs: async (on) => {
        const source = resolvePath(on, staged);
        await on.writeFile(source, await Bun.file(cliBuild.path).bytes(), 0o700);
        return { mode: 0o755, path: cliBinaryPath, sha256: cliBuild.sha256, source };
      },
      meta: cli,
    },
    {
      executor: serviceExecutor,
      inputs: async () => {
        listen = await installedListen(await serviceExecutor(), system, unit);
        return {
          account,
          stopped: true,
          system,
          ...(system === 'macos' ? { unit } : {}),
        };
      },
      meta: stopped,
    },
    {
      executor: async () => executor(managed),
      inputs: async (on) => ({ ...agentPaths(on), attempt }),
      meta: expected,
    },
    {
      executor: serviceExecutor,
      inputs: async () => {
        const paths = agentPaths(await executor(managed));
        return {
          account,
          agent: paths.agent,
          ...macosUnit(system, unit, connection.installed),
          listen,
          state: paths.state,
          system,
        };
      },
      meta: service,
    },
  ];
  const store = hubRunStore(context.database);
  store.endStopped(node, context.now());
  const record = await carryOutHubRun(
    {
      backupStamp: `reinstall-${attempt}`,
      formulas: context.formulas,
      now: context.now,
      secrets: () => [],
      store,
    },
    node,
    newRunIdentity(),
    steps,
  );
  try {
    const on = await executor(managed);
    await on.remove(resolvePath(on, staged));
  } catch {
    // A staged copy left behind is harmless: the next reinstall writes its own.
  }
  const notCompleted = record.operations.find((each) => each.status !== 'completed');
  if (notCompleted !== undefined) {
    return failed(
      `The reinstall run ${record.run} stopped at ${notCompleted.operation}: ${notCompleted.detail ?? notCompleted.status}`,
    );
  }
  // A settled login-session agent can still be offline. Do not wait for a report or ask the
  // operator to recover a service that launchd will start at login.
  if (system === 'macos' && unit === 'login-session') {
    const on = await executor(managed);
    const uid = (await mustRun(on, 'id', ['-u'])).stdout.trim();
    if (!(await desktopSession(on, uid))) {
      return {
        detail: `The binaries were placed, but ${account} has no desktop session. The Agent starts at the next login.`,
        kind: 'unreached',
      };
    }
  }
  return { kind: 'placed' };
}
