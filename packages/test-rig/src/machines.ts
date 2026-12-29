import { createHash } from 'node:crypto';

import type { CloudImage } from './cloud.ts';

export const MACHINE_KINDS = ['linux', 'macos', 'ubuntu'] as const;

/** `linux` is Debian, the first Linux test machine; `ubuntu` came later and is named for itself. */
export type MachineKind = (typeof MACHINE_KINDS)[number];

/** What `up` starts when no kind is named. */
const DEFAULT_KINDS: readonly MachineKind[] = ['linux', 'macos'];

/** Every test machine on the Mac, whichever checkout started it, has a name that starts with this. */
export const RIG_PREFIX = 'handspike-rig-';

/** The administrator account the rig creates on each test machine. */
export const RIG_USER = 'user';

/** The account the Cirrus Labs images ship with, whose password is publicly known. */
export const IMAGE_USER = 'admin';

export const SSH_PORT = 22;

/** How the rig builds one test machine. */
export type MachineSpec = {
  kind: MachineKind;
  /**
   * A Cirrus Labs Tart image pinned by digest, or a distribution's own cloud image pinned by
   * checksum, so every start is the same machine.
   */
  image: string | CloudImage;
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
  ubuntu: {
    cpu: 2,
    // Cirrus Labs publishes no Ubuntu 26.04 image. Canonical signs the SHA256SUMS file that holds
    // this checksum with the key D2EB44626FDDC30B513D5BB71A5D6C4C7DB87C81.
    image: {
      disk: {
        sha256: '7fd0f52ad740e2ab1b174b3019eded655ed9334a5815098eb0e8c0056b9ee950',
        url: 'https://cloud-images.ubuntu.com/releases/resolute/release-20261212/ubuntu-26.04-server-cloudimg-arm64.img',
      },
      guestAgent: {
        sha256: 'c95d17d307b93e39f985e99cff447c649681bda03d444eaccf5048edda7fe4df',
        url: 'https://github.com/cirruslabs/tart-guest-agent/releases/download/v0.16.0/tart-guest-agent_0.16.0_linux_arm64.deb',
      },
    },
    kind: 'ubuntu',
    memoryMb: 2048,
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
  return MACHINE_KINDS.some((kind) => kind === value);
}

/** The kinds to start, in the rig's own order and without repeats; the defaults when none is named. */
export function selectKinds(only: readonly MachineKind[] | undefined): MachineKind[] {
  if (only === undefined || only.length === 0) {
    return [...DEFAULT_KINDS];
  }
  return MACHINE_KINDS.filter((kind) => only.includes(kind));
}
