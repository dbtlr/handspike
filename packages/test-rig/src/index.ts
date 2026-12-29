import { DEFAULT_CACHE_DIR, prepareCloudImage } from './cloud.ts';
import { systemHost } from './host.ts';
import { down as rigDown, status as rigStatus, up as rigUp } from './rig.ts';
import type { DownOptions, RigDeps, RigOptions, UpOptions } from './rig.ts';
import type { Rig } from './state.ts';

export type { MachineKind } from './machines.ts';
export type { Rig, Machine } from './state.ts';
export type { DownOptions, RigOptions, UpOptions } from './rig.ts';
export { RigError } from './rig.ts';
export { askpassEnv, sshArgs } from './ssh.ts';

/** 18 random bytes as base64url: 24 characters, none that a shell or chpasswd treats specially. */
function generatePassword(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
}

const deps: RigDeps = {
  generatePassword,
  host: systemHost,
  prepareCloudImage: (image) => prepareCloudImage(systemHost, image, DEFAULT_CACHE_DIR),
};

/** Start the test machines; resolves once each accepts a password login with sudo. */
export function up(options: UpOptions = {}): Promise<Rig> {
  return rigUp(options, deps);
}

/** The state directory's test rig, or null when no test machine exists. */
export function status(options: RigOptions = {}): Promise<Rig | null> {
  return rigStatus(options, deps);
}

/** Remove the state directory's test rig and its state, or one test machine named by `guest`. */
export function down(options: DownOptions = {}): Promise<{ removed: string[] }> {
  return rigDown(options, deps);
}
