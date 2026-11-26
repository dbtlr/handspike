import { readIdentity } from '@handspike/engine/fleet/identity.js';
import { loadFleet, locateRepo } from '@handspike/engine/fleet/repo.js';
import { hostRow } from '@handspike/engine/fleet/view.js';
import type { ActionHandler } from '@loomcli/core';

import type { list } from '../commands/host.js';

export const listHosts: ActionHandler<typeof list> = async ({ host, options, out }) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const self = await readIdentity(host.home);
  await out.results(fleet.hosts.map((h) => hostRow(h, self)));
};
