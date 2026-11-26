import { identityPath, readIdentity } from '@handspike/engine/fleet/identity.js';
import { findHost, loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { hostRow } from '@handspike/engine/fleet/view.js';
import type { ActionHandler } from '@loomcli/core';

import type { show } from '../commands/host.js';

export const showHost: ActionHandler<typeof show> = async ({ args, host, options, out }) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const self = await readIdentity(host.home);
  const name =
    args.name ??
    self ??
    out.fatal(
      `This machine has no fleet identity at ${identityPath(host.home)}. Name a host, or run handspike host add <name> --this.`,
    );
  await out.results([hostRow(findHost(fleet, name), self)]);
};
