import { systemHost } from './host.ts';
import { down as rigDown, status as rigStatus, up as rigUp } from './rig.ts';
import type { RigDeps, RigOptions, UpOptions } from './rig.ts';
import type { Rig } from './state.ts';

export type { MachineKind } from './machines.ts';
export type { Rig, Machine } from './state.ts';
export type { RigOptions, UpOptions } from './rig.ts';
export { RigError } from './rig.ts';
export { askpassEnv, sshArgs } from './ssh.ts';

/** 18 random bytes as base64url: 24 characters, none that a shell or chpasswd treats specially. */
export function generatePassword(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
}

const deps: RigDeps = { generatePassword, host: systemHost };

/** Start the test machines; resolves once each accepts a password login with sudo. */
export function up(options: UpOptions = {}): Promise<Rig> {
  return rigUp(options, deps);
}

/** The test rig that runs, or null when there is none. */
export function status(options: RigOptions = {}): Promise<Rig | null> {
  return rigStatus(options, deps);
}

/** Remove every test machine and the rig's state. */
export function down(options: RigOptions = {}): Promise<{ removed: string[] }> {
  return rigDown(options, deps);
}
