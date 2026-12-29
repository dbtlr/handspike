import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { CLOUD_DISK_GB } from './cloud.ts';
import type { CloudImage, PreparedImage } from './cloud.ts';
import { HOST_KEYS_COMMAND, parseHostKeys, setupScript } from './guest.ts';
import type { Host, Launched } from './host.ts';
import {
  isRigMachineName,
  MACHINE_SPECS,
  machineName,
  ownsMachine,
  RIG_PREFIX,
  RIG_USER,
  selectKinds,
  SSH_PORT,
} from './machines.ts';
import type { MachineKind, MachineSpec } from './machines.ts';
import { DEFAULT_STATE_DIR, describeOthers } from './owners.ts';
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
  writeKnownHosts,
  writeRigRecord,
} from './state.ts';
import type { Machine, Rig } from './state.ts';
import {
  cloneVm,
  configureVm,
  createVm,
  deleteVm,
  execInVm,
  fillDisk,
  listVms,
  startVm,
  stopVm,
  TartError,
  vmAddress,
} from './tart.ts';
import type { VmEntry } from './tart.ts';

export type RigOptions = {
  /** Defaults to `.scratch/test-rig` at the repository root. */
  stateDir?: string;
};

export type UpOptions = RigOptions & {
  /** The test machines to start; Debian and macOS when omitted. */
  only?: MachineKind[];
};

export type DownOptions = RigOptions & {
  /** Remove this test machine alone, whoever started it, and no state. */
  guest?: string;
};

/** What the rig needs from the world, so tests can replace Tart, SSH, and randomness. */
export type RigDeps = {
  host: Host;
  generatePassword: () => string;
  prepareCloudImage: (image: CloudImage) => Promise<PreparedImage>;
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

function stateDirOf(options: RigOptions): string {
  const stateDir = resolve(options.stateDir ?? DEFAULT_STATE_DIR);
  // The path goes into an OpenSSH option, where these characters parse differently by version.
  if (/["\\]/u.test(stateDir)) {
    throw new RigError(`The state directory ${stateDir} has a double quote or a backslash in it.`);
  }
  return stateDir;
}

/**
 * Retry `attempt` until it returns true, `timeoutMs` passes, or `signal` aborts; returns whether
 * it succeeded.
 */
async function retryUntil(
  host: Host,
  timeoutMs: number,
  signal: AbortSignal,
  attempt: () => Promise<boolean>,
): Promise<boolean> {
  const deadline = host.now() + timeoutMs;
  while (!signal.aborted) {
    // Each attempt waits for the one before it: the machine is not ready yet.
    // oxlint-disable-next-line eslint/no-await-in-loop
    if (await attempt()) {
      // A success that arrives after the abort is about a machine that has gone.
      return !signal.aborted;
    }
    if (host.now() >= deadline) {
      return false;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop
    await host.sleep(RETRY_INTERVAL_MS);
  }
  return false;
}

function logTail(file: string): string {
  try {
    return readFileSync(file, 'utf8').trim().split('\n').slice(-5).join('\n');
  } catch {
    return '';
  }
}

/**
 * Tracks whether the VM's `tart run` process has ended. `signal` aborts when it does, which kills
 * the Tart commands and stops the retries that wait on the VM, and `error()` then reports the
 * process's log, which is where Tart says that the Mac runs too many macOS VMs.
 */
type VmWatch = { signal: AbortSignal; error: () => RigError | undefined };

function watchVm(name: string, launched: Launched, log: string): VmWatch {
  const controller = new AbortController();
  let exitError: RigError | undefined;
  const watch = async () => {
    const code = await launched.exited;
    const tail = logTail(log);
    exitError = new RigError(`tart run ${name} exited with code ${code}${tail ? `: ${tail}` : ''}`);
    controller.abort(exitError);
  };
  void watch();
  return { error: () => exitError, signal: controller.signal };
}

/** A started test machine, and the watch on its VM that later steps wait under. */
type Started = { machine: Machine; vm: VmWatch };

/**
 * Create, boot, and set up one test machine, up to the point where SSH should accept a login.
 * Adds the VM's name to `cloned` as soon as it exists, so a failed `up` removes only its own VMs.
 */
async function startMachine(
  deps: RigDeps,
  stateDir: string,
  spec: MachineSpec,
  cloned: string[],
): Promise<Started> {
  const { host } = deps;
  const name = machineName(spec.kind, stateDir);
  const password = deps.generatePassword();
  writeCredential(stateDir, name, password);

  const { image } = spec;
  let seed: string | undefined;
  if (typeof image === 'string') {
    await cloneVm(host, image, name);
    cloned.push(name);
  } else {
    const prepared = await deps.prepareCloudImage(image);
    ({ seed } = prepared);
    await createVm(host, name, CLOUD_DISK_GB);
    cloned.push(name);
    await fillDisk(host, name, prepared.disk);
  }
  await configureVm(host, name, spec);
  const log = logPath(stateDir, name);
  const vm = watchVm(name, startVm(host, name, log, seed), log);
  const { signal } = vm;

  try {
    const address = await vmAddress(host, name, ADDRESS_WAIT_SECONDS, signal);
    const agentReady = await retryUntil(
      host,
      GUEST_AGENT_WAIT_MS,
      signal,
      async () => (await execInVm(host, name, ['true'], { signal })).code === 0,
    );
    if (!agentReady) {
      throw new RigError(`the guest agent in ${name} did not answer`);
    }

    const setup = await execInVm(host, name, ['sudo', 'sh', '-c', setupScript(spec.kind)], {
      signal,
      stdin: `${password}\n`,
    });
    if (setup.code !== 0) {
      throw new RigError(`setting up ${name} failed (exit ${setup.code}): ${setup.stderr.trim()}`);
    }
    const hostKeys = await readHostKeys(host, name, signal);

    const machine: Machine = {
      address,
      askpassFile: askpassPath(stateDir, name),
      hostKeys,
      kind: spec.kind,
      name,
      passwordFile: passwordPath(stateDir, name),
      port: SSH_PORT,
      user: RIG_USER,
    };
    return { machine, vm };
  } catch (error) {
    throw vm.error() ?? error;
  }
}

/** The VM's SSH host keys, read through its guest agent rather than over SSH. */
async function readHostKeys(host: Host, name: string, signal?: AbortSignal): Promise<string[]> {
  const keys = await execInVm(
    host,
    name,
    HOST_KEYS_COMMAND,
    signal === undefined ? {} : { signal },
  );
  const hostKeys = parseHostKeys(keys.stdout);
  if (keys.code !== 0 || hostKeys.length === 0) {
    throw new RigError(`reading the host keys of ${name} failed`);
  }
  return hostKeys;
}

async function waitForLogin(deps: RigDeps, rig: Rig, { machine, vm }: Started): Promise<void> {
  const password = readPassword(machine.passwordFile);
  const ready = await retryUntil(deps.host, LOGIN_WAIT_MS, vm.signal, () =>
    canLogInWithSudo(deps.host, machine, rig.knownHostsFile, password, vm.signal),
  );
  if (!ready) {
    throw (
      vm.error() ??
      new RigError(
        `${machine.name} did not accept a password login with sudo at ${machine.address}`,
      )
    );
  }
}

/** The test machines on the Mac: those the state directory's rig started, and all others. */
async function rigVms(
  host: Host,
  stateDir: string,
): Promise<{ own: VmEntry[]; others: VmEntry[] }> {
  const vms = (await listVms(host)).filter((vm) => isRigMachineName(vm.name));
  return {
    others: vms.filter((vm) => !ownsMachine(stateDir, vm.name)),
    own: vms.filter((vm) => ownsMachine(stateDir, vm.name)),
  };
}

function namesOf(vms: readonly VmEntry[]): string[] {
  return vms.map((vm) => vm.name);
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

function sameKeys(actual: readonly string[] | null, recorded: readonly string[]): boolean {
  return (
    actual !== null &&
    actual.length === recorded.length &&
    actual.every((key) => recorded.includes(key))
  );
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
 * Refuses while any test machine on the Mac or a recorded rig exists. Removes what it started when
 * it fails.
 */
export async function up(options: UpOptions, deps: RigDeps): Promise<Rig> {
  const stateDir = stateDirOf(options);
  const { others, own } = await rigVms(deps.host, stateDir);
  if (own.length > 0) {
    throw new RigError(
      `The test rig of ${stateDir} already exists (${namesOf(own).join(', ')}). ${DOWN_HINT}`,
    );
  }
  if (others.length > 0) {
    throw new RigError(
      `Another test rig exists: ${await describeOthers(deps.host, namesOf(others))}`,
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

    const rig: Rig = {
      knownHostsFile: knownHostsPath(stateDir),
      machines: machines.map(({ machine }) => machine),
      stateDir,
    };
    writeKnownHosts(rig);
    const logins = await Promise.allSettled(machines.map((each) => waitForLogin(deps, rig, each)));
    const loginFailure = firstFailure(logins);
    if (loginFailure !== undefined) {
      throw loginFailure;
    }
    // A VM that ended after its own login, while another machine's was still pending.
    const exited = machines.map(({ vm }) => vm.error()).find((each) => each !== undefined);
    if (exited !== undefined) {
      throw exited;
    }
    writeRigRecord(rig);
    return rig;
  } catch (error) {
    let remaining: string[];
    try {
      // Only what this call cloned: an overlapping `up` with this state directory uses the same names.
      const results = await Promise.allSettled(
        cloned.map((name) => removeVm(deps.host, name, true)),
      );
      const cleanupFailure = firstFailure(results);
      if (cleanupFailure !== undefined) {
        throw cleanupFailure;
      }
      removeRigFiles(stateDir);
      remaining = namesOf((await rigVms(deps.host, stateDir)).own);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `starting the test rig failed (${messageOf(error)}), and so did removing it (${messageOf(cleanupError)}). ${DOWN_HINT}`,
        { cause: cleanupError },
      );
    }
    // A clone that failed after creating its VM, or an overlapping call's VM, is still there.
    if (remaining.length > 0) {
      throw new RigError(
        `${messageOf(error)}. Test machines remain (${remaining.join(', ')}). ${DOWN_HINT}`,
        { cause: error },
      );
    }
    throw error;
  }
}

/**
 * The state directory's rig, or null when no test machine exists. Throws when the recorded rig and
 * its test machines disagree, and when only another rig exists.
 */
export async function status(options: RigOptions, deps: RigDeps): Promise<Rig | null> {
  const stateDir = stateDirOf(options);
  const rig = readRecordedRig(stateDir);
  const { others, own } = await rigVms(deps.host, stateDir);
  if (rig === null && own.length > 0) {
    throw new RigError(
      `Test machines exist (${namesOf(own).join(', ')}) but ${stateDir} records no rig. ${DOWN_HINT}`,
    );
  }
  if (rig === null && others.length > 0) {
    throw new RigError(
      `${stateDir} has no test rig, but another exists: ${await describeOthers(deps.host, namesOf(others))}`,
    );
  }
  if (rig === null) {
    return null;
  }

  const recorded = new Set(rig.machines.map((machine) => machine.name));
  const running = new Set(namesOf(own.filter((vm) => vm.running)));
  const sameMachines =
    own.length === recorded.size &&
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
    // A later start with this state directory reuses the name and can get the same address; every
    // start makes new host keys, so the keys tell the two apart.
    // oxlint-disable-next-line eslint/no-await-in-loop
    const hostKeys = await readHostKeys(deps.host, machine.name).catch(() => null);
    if (!sameKeys(hostKeys, machine.hostKeys)) {
      throw new RigError(
        `${machine.name} is not the test machine ${stateDir} records: its host keys changed. ${DOWN_HINT}`,
      );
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

async function removeGuest(host: Host, name: string): Promise<void> {
  if (!isRigMachineName(name)) {
    throw new RigError(`${name} is not a test machine: its name does not start with ${RIG_PREFIX}`);
  }
  const vm = (await listVms(host)).find((each) => each.name === name);
  if (vm === undefined) {
    throw new RigError(`The test machine ${name} does not exist.`);
  }
  await removeVm(host, vm.name, vm.running);
}

/** The names in `rig.json`, or none when it is missing or unreadable. */
function recordedNames(stateDir: string): string[] {
  try {
    return readRig(stateDir)?.machines.map((machine) => machine.name) ?? [];
  } catch (error) {
    if (error instanceof RigStateError) {
      return [];
    }
    throw error;
  }
}

/**
 * Remove the test machines that the state directory's rig started, recorded or not, and the files
 * it wrote. Throws when there is nothing of its own to remove but another rig exists, and keeps the
 * files when they record a test machine that still exists but is not its own by name.
 */
export async function down(options: DownOptions, deps: RigDeps): Promise<{ removed: string[] }> {
  if (options.guest !== undefined) {
    await removeGuest(deps.host, options.guest);
    return { removed: [options.guest] };
  }

  const stateDir = stateDirOf(options);
  const { others, own } = await rigVms(deps.host, stateDir);
  const results = await Promise.allSettled(
    own.map((vm) => removeVm(deps.host, vm.name, vm.running)),
  );
  const failure = firstFailure(results);
  if (failure !== undefined) {
    throw failure;
  }
  // The rig of a moved checkout, or one from before names had an owner. Another checkout can have a
  // test machine of that name by now, so the record alone does not make it safe to remove.
  const recorded = recordedNames(stateDir);
  const unproven = namesOf(others).filter((name) => recorded.includes(name));
  if (unproven.length > 0) {
    throw new RigError(
      `${stateDir} records ${unproven.join(', ')}, but the name does not show that this rig started it. Nothing of it was removed. See "Remove an abandoned test machine" in packages/test-rig/README.md.`,
    );
  }
  const hadFiles = removeRigFiles(stateDir);
  if (own.length === 0 && !hadFiles && others.length > 0) {
    throw new RigError(
      `${stateDir} has no test rig to remove. Another exists: ${await describeOthers(deps.host, namesOf(others))}`,
    );
  }
  return { removed: namesOf(own) };
}
