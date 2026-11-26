import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { HOST_KEYS_COMMAND, parseHostKeys, setupScript } from './guest.ts';
import type { Host, Launched } from './host.ts';
import { isRigMachineName, MACHINE_SPECS, RIG_USER, selectKinds, SSH_PORT } from './machines.ts';
import type { MachineKind, MachineSpec } from './machines.ts';
import { canLogInWithSudo } from './ssh.ts';
import {
  askpassPath,
  ensureStateDir,
  knownHostsPath,
  logPath,
  passwordPath,
  readPassword,
  readRig,
  RigStateError,
  removeRigFiles,
  writeCredential,
  writeRig,
} from './state.ts';
import type { Machine, Rig } from './state.ts';
import {
  cloneVm,
  configureVm,
  deleteVm,
  execInVm,
  listVms,
  startVm,
  stopVm,
  TartError,
  vmAddress,
} from './tart.ts';

export type RigOptions = {
  /** Defaults to `.scratch/test-rig` at the repository root. */
  stateDir?: string;
};

export type UpOptions = RigOptions & {
  /** The test machines to start; both when omitted. */
  only?: MachineKind[];
};

/** What the rig needs from the world, so tests can replace Tart, SSH, and randomness. */
export type RigDeps = {
  host: Host;
  generatePassword: () => string;
};

/** A failure the operator resolves, such as a rig that already exists. */
export class RigError extends Error {
  override name = 'RigError';
}

const DOWN_HINT = 'Run `bun run rig:down` (or `down` with the same stateDir) first.';

/** How long a test machine gets for each stage of starting. */
const ADDRESS_WAIT_SECONDS = 180;
const GUEST_AGENT_WAIT_MS = 120_000;
const LOGIN_WAIT_MS = 120_000;
const RETRY_INTERVAL_MS = 2000;

export const DEFAULT_STATE_DIR = resolve(import.meta.dirname, '../../../.scratch/test-rig');

function stateDirOf(options: RigOptions): string {
  return resolve(options.stateDir ?? DEFAULT_STATE_DIR);
}

/** Retry `attempt` until it returns true or `timeoutMs` passes; returns whether it succeeded. */
async function retryUntil(
  host: Host,
  timeoutMs: number,
  attempt: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = host.now() + timeoutMs;
  for (;;) {
    // Each attempt waits for the one before it: the machine is not ready yet.
    // oxlint-disable-next-line eslint/no-await-in-loop
    if (await attempt()) {
      return true;
    }
    if (host.now() >= deadline) {
      return false;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await host.sleep(RETRY_INTERVAL_MS);
  }
}

function logTail(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-5).join('\n');
  } catch {
    return '';
  }
}

/**
 * Wait for `work`, but fail at once if the VM's `tart run` process ends first, with its log,
 * which is where Tart reports that the Mac runs too many macOS VMs.
 */
async function unlessVmExits<T>(
  name: string,
  launched: Launched,
  log: string,
  work: Promise<T>,
): Promise<T> {
  // Neither side rejects, so whichever loses the race cannot surface as an unhandled rejection.
  const settled = (async () => {
    try {
      return { done: true as const, value: await work };
    } catch (error) {
      return { done: true as const, error };
    }
  })();
  const exited = (async () => ({ code: await launched.exited, done: false as const }))();

  const winner = await Promise.race([settled, exited]);
  if (!winner.done) {
    const tail = logTail(log);
    throw new RigError(
      `tart run ${name} exited with code ${winner.code}${tail ? `: ${tail}` : ''}`,
    );
  }
  if ('error' in winner) {
    throw winner.error;
  }
  return winner.value;
}

/**
 * Clone, boot, and set up one test machine, up to the point where SSH should accept a login.
 * Adds the VM's name to `cloned` as soon as it exists, so a failed `up` removes only its own VMs.
 */
async function startMachine(
  deps: RigDeps,
  stateDir: string,
  spec: MachineSpec,
  cloned: string[],
): Promise<Machine> {
  const { host } = deps;
  const password = deps.generatePassword();
  writeCredential(stateDir, spec.name, password);

  await cloneVm(host, spec.image, spec.name);
  cloned.push(spec.name);
  await configureVm(host, spec.name, spec);
  const log = logPath(stateDir, spec.name);
  const launched = startVm(host, spec.name, log);
  const guard = <T>(work: Promise<T>) => unlessVmExits(spec.name, launched, log, work);

  const address = await guard(vmAddress(host, spec.name, ADDRESS_WAIT_SECONDS));
  const agentReady = await guard(
    retryUntil(
      host,
      GUEST_AGENT_WAIT_MS,
      async () => (await execInVm(host, spec.name, ['true'])).code === 0,
    ),
  );
  if (!agentReady) {
    throw new RigError(`the guest agent in ${spec.name} did not answer`);
  }

  const setup = await execInVm(
    host,
    spec.name,
    ['sudo', 'sh', '-c', setupScript(spec.kind)],
    `${password}\n`,
  );
  if (setup.code !== 0) {
    throw new RigError(
      `setting up ${spec.name} failed (exit ${setup.code}): ${setup.stderr.trim()}`,
    );
  }
  const keys = await execInVm(host, spec.name, HOST_KEYS_COMMAND);
  const hostKeys = parseHostKeys(keys.stdout);
  if (keys.code !== 0 || hostKeys.length === 0) {
    throw new RigError(`reading the host keys of ${spec.name} failed`);
  }

  return {
    address,
    askpassFile: askpassPath(stateDir, spec.name),
    hostKeys,
    kind: spec.kind,
    name: spec.name,
    passwordFile: passwordPath(stateDir, spec.name),
    port: SSH_PORT,
    user: RIG_USER,
  };
}

async function waitForLogin(deps: RigDeps, rig: Rig, machine: Machine): Promise<void> {
  const password = readPassword(machine.passwordFile);
  const ready = await retryUntil(deps.host, LOGIN_WAIT_MS, () =>
    canLogInWithSudo(deps.host, machine, rig.knownHostsFile, password),
  );
  if (!ready) {
    throw new RigError(
      `${machine.name} did not accept a password login with sudo at ${machine.address}`,
    );
  }
}

async function rigVmNames(host: Host): Promise<string[]> {
  return (await listVms(host)).filter((vm) => isRigMachineName(vm.name)).map((vm) => vm.name);
}

/** The recorded rig, with the way out named when its state file is unreadable. */
function readRecordedRig(stateDir: string): Rig | null {
  try {
    return readRig(stateDir);
  } catch (error) {
    if (error instanceof RigStateError) {
      throw new RigError(`${error.message}. ${DOWN_HINT}`, { cause: error });
    }
    throw error;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The first rejection among settled promises, after all of them have finished. */
function firstFailure(results: PromiseSettledResult<unknown>[]): unknown {
  return results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
    ?.reason;
}

/**
 * Start the test machines and return once each accepts a password login with sudo.
 * Refuses while any test machine or a recorded rig exists. Removes what it started when it fails.
 */
export async function up(options: UpOptions, deps: RigDeps): Promise<Rig> {
  const stateDir = stateDirOf(options);
  const existing = await rigVmNames(deps.host);
  if (existing.length > 0) {
    throw new RigError(
      `A test rig already exists (${existing.join(', ')}), maybe from another checkout. ${DOWN_HINT}`,
    );
  }
  if (readRecordedRig(stateDir) !== null) {
    throw new RigError(`${stateDir} still records a test rig. ${DOWN_HINT}`);
  }

  ensureStateDir(stateDir);
  const cloned: string[] = [];
  try {
    const specs = selectKinds(options.only).map((kind) => MACHINE_SPECS[kind]);
    const started = await Promise.allSettled(
      specs.map((spec) => startMachine(deps, stateDir, spec, cloned)),
    );
    const startFailure = firstFailure(started);
    if (startFailure !== undefined) {
      throw startFailure;
    }
    const machines = started.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    );

    const rig: Rig = { knownHostsFile: knownHostsPath(stateDir), machines, stateDir };
    writeRig(rig);
    const logins = await Promise.allSettled(
      machines.map((machine) => waitForLogin(deps, rig, machine)),
    );
    const loginFailure = firstFailure(logins);
    if (loginFailure !== undefined) {
      throw loginFailure;
    }
    return rig;
  } catch (error) {
    try {
      // Only what this call cloned: another checkout's `up` may have started its own VMs since.
      const results = await Promise.allSettled(
        cloned.map((name) => removeVm(deps.host, name, true)),
      );
      const cleanupFailure = firstFailure(results);
      if (cleanupFailure !== undefined) {
        throw cleanupFailure;
      }
      removeRigFiles(stateDir);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `starting the test rig failed (${messageOf(error)}), and so did removing it (${messageOf(cleanupError)}). ${DOWN_HINT}`,
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

/**
 * The rig that runs, or null when there is none. Throws when the recorded rig and the test
 * machines that exist disagree.
 */
export async function status(options: RigOptions, deps: RigDeps): Promise<Rig | null> {
  const stateDir = stateDirOf(options);
  const rig = readRecordedRig(stateDir);
  const vms = (await listVms(deps.host)).filter((vm) => isRigMachineName(vm.name));
  if (rig === null && vms.length === 0) {
    return null;
  }
  if (rig === null) {
    throw new RigError(
      `Test machines exist (${vms.map((vm) => vm.name).join(', ')}) but ${stateDir} records no rig. ${DOWN_HINT}`,
    );
  }

  const recorded = new Set(rig.machines.map((machine) => machine.name));
  const running = new Set(vms.filter((vm) => vm.running).map((vm) => vm.name));
  const sameMachines =
    vms.length === recorded.size &&
    recorded.size === running.size &&
    [...recorded].every((name) => running.has(name));
  if (!sameMachines) {
    throw new RigError(
      `The recorded test rig does not match the test machines that run. ${DOWN_HINT}`,
    );
  }
  for (const machine of rig.machines) {
    // Machines are few, and each lookup is fast.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const address = await vmAddress(deps.host, machine.name, 0).catch(() => null);
    if (address !== machine.address) {
      throw new RigError(`${machine.name} is no longer at ${machine.address}. ${DOWN_HINT}`);
    }
  }
  return rig;
}

async function removeVm(host: Host, name: string, running: boolean): Promise<void> {
  if (running) {
    try {
      await stopVm(host, name);
    } catch (error) {
      // A VM that stopped on its own since the listing can still be deleted.
      if (!(error instanceof TartError)) {
        throw error;
      }
    }
  }
  await deleteVm(host, name);
}

/** Remove every test machine, recorded or not, and the files the rig wrote. */
export async function down(options: RigOptions, deps: RigDeps): Promise<{ removed: string[] }> {
  const stateDir = stateDirOf(options);
  const vms = (await listVms(deps.host)).filter((vm) => isRigMachineName(vm.name));
  const results = await Promise.allSettled(
    vms.map((vm) => removeVm(deps.host, vm.name, vm.running)),
  );
  const failure = firstFailure(results);
  if (failure !== undefined) {
    throw failure;
  }
  removeRigFiles(stateDir);
  return { removed: vms.map((vm) => vm.name) };
}
