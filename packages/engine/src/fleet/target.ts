import { FatalError } from '@loomcli/core';

import { identityPath, readIdentity } from './identity.js';
import { findHost } from './repo.js';
import type { Fleet } from './repo.js';
import type { Host } from './schema.js';

/** The host a Command acts on: the one named, else this machine. Says which, and whether it is this machine. */
export async function targetHost(
  fleet: Fleet,
  named: string | undefined,
  home: string,
): Promise<{ host: Host; local: boolean }> {
  const self = await readIdentity(home);
  const name = named ?? self;
  if (name === undefined) {
    throw new FatalError(
      `This machine has no fleet identity at ${identityPath(home)}. Pass --host, or run handspike host add <name> --this.`,
    );
  }
  return { host: findHost(fleet, name), local: name === self };
}
