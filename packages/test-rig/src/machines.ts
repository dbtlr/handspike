import { createHash } from 'node:crypto';

export type MachineKind = 'linux' | 'macos';

export const MACHINE_KINDS: readonly MachineKind[] = ['linux', 'macos'];

/** Every test machine on the Mac, whichever checkout started it, has a name that starts with this. */
export const RIG_PREFIX = 'handspike-rig-';

/** The administrator account the rig creates on each test machine. */
export const RIG_USER = 'user';

/** The account the base images ship with, whose password is publicly known. */
export const IMAGE_USER = 'admin';

export const SSH_PORT = 22;

/** How the rig builds one test machine. */
export type MachineSpec = {
  kind: MachineKind;
  /** A Cirrus Labs Tart image, pinned by digest so every start is the same machine. */
  image: string;
  cpu: number;
  memoryMb: number;
};

export const MACHINE_SPECS: Readonly<Record<MachineKind, MachineSpec>> = {
  linux: {
    cpu: 2,
    // debian:trixie
    image:
      'ghcr.io/cirruslabs/debian@sha256:74f0de37c757af07910e18fec88c80bcf828259ff01a0b0e1daa596b3281c7cb',
    kind: 'linux',
    memoryMb: 2048,
  },
  macos: {
    cpu: 4,
    // macos-sequoia-base
    image:
      'ghcr.io/cirruslabs/macos-sequoia-base@sha256:4947ac5ab1b2fdc46ab856132d2ba958f8e45b5f85192c66370dafc028c514dd',
    kind: 'macos',
    memoryMb: 4096,
  },
};

export function isRigMachineName(name: string): boolean {
  return name.startsWith(RIG_PREFIX);
}

/**
 * The name of the test machine that the rig with this absolute state directory starts. The suffix
 * identifies the state directory, so a name alone tells whose test machine it is, also when the
 * start was interrupted before it recorded anything.
 */
export function machineName(kind: MachineKind, stateDir: string): string {
  const owner = createHash('sha256').update(stateDir).digest('hex').slice(0, 8);
  return `${RIG_PREFIX}${kind}-${owner}`;
}

/** Whether the rig with this absolute state directory started the test machine. */
export function ownsMachine(stateDir: string, name: string): boolean {
  return MACHINE_KINDS.some((kind) => machineName(kind, stateDir) === name);
}

export function isMachineKind(value: string): value is MachineKind {
  return value === 'linux' || value === 'macos';
}

/** The kinds to start, in the rig's own order and without repeats; both when none is named. */
export function selectKinds(only: readonly MachineKind[] | undefined): MachineKind[] {
  if (only === undefined || only.length === 0) {
    return [...MACHINE_KINDS];
  }
  return MACHINE_KINDS.filter((kind) => only.includes(kind));
}
