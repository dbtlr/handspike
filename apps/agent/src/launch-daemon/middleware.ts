import type { Middleware } from '@loomcli/core';

import type { launchDaemon } from './plugin.js';

/**
 * Routes each `service` child on macOS by `routeServiceChild`. Every other command, and every
 * command on another platform, goes straight on to Loom. For `daemon`, the middleware carries the
 * child out with `./manage.ts` and does not call `next`; for `status` it sends the same result Loom's
 * status sends, with the daemon's file as the unit and `daemonDetails` as the rows.
 */
const middleware: Middleware<typeof launchDaemon> = async ({
  command,
  host,
  next: continueChain,
}) => {
  if (host.platform === 'darwin' && command.path[0] === 'service') {
    throw new Error('not implemented');
  }
  await continueChain();
};

export default middleware;
