import type { ActionHandler } from '@loomcli/core';

import type { list } from '../commands/host.js';
import { readIdentity } from '../fleet/identity.js';
import { loadFleet, locateRepo } from '../fleet/repo.js';
import { hostRow } from '../fleet/view.js';

export const listHosts: ActionHandler<typeof list> = async ({ host, options, out }) => {
  const fleet = await loadFleet(locateRepo(options.repo, host.cwd));
  const self = await readIdentity(host.home);
  await out.results(fleet.hosts.map((h) => hostRow(h, self)));
};
