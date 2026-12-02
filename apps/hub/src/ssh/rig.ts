import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { scratchRoot } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';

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

/** Agent builds for the rig's targets, each made once, in a scratch folder removed by `remove`. */
export type RigBuilds = {
  /** The Agent built for the target, made on the first call. */
  build: (target: BuildTarget) => Promise<string>;
  /** Removes the builds; call it after the file's tests. */
  remove: () => void;
};

/** Agent builds for a test file, made with `loom build` from `apps/agent`. */
export function rigBuilds(): RigBuilds {
  let folder: string | undefined;
  const built = new Map<BuildTarget, Promise<string>>();
  const make = async (target: BuildTarget): Promise<string> => {
    if (folder === undefined) {
      mkdirSync(scratchRoot, { recursive: true });
      folder = mkdtempSync(join(scratchRoot, 'ssh-rig-build-'));
    }
    const out = join(folder, `handspike-agent-${target}`);
    const answer = await processHandle().spawn(
      'bunx',
      ['loom', 'build', '--target', `bun-${target}`, '--out', out],
      { cwd: join(workspace, 'apps/agent'), env: { ...process.env } },
    ).exited;
    if (answer.kind !== 'exited' || answer.code !== 0 || !existsSync(out)) {
      throw new Error(
        `The Agent build for ${target} failed: ${answer.kind === 'exited' ? answer.stderr.text : answer.kind}`,
      );
    }
    return out;
  };
  return {
    build: async (target) => {
      let found = built.get(target);
      if (found === undefined) {
        found = make(target);
        built.set(target, found);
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
