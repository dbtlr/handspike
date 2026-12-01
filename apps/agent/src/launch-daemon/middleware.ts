import type { Middleware } from '@loomcli/core';

import type { launchDaemon } from './plugin.js';

/**
 * Handles each `service` child before Loom's runs. Every other command goes straight on to Loom,
 * and so does a `service` child whose `request` is `null`, which means core holds an input fault,
 * so Loom reports the usage error; the middleware acts only on a validated request.
 *
 * - macOS: routes by `routeServiceChild`. For `daemon` it carries the child out with `./manage.ts`
 *   and does not continue the chain; for `status` it sends the same result Loom's status sends, with
 *   the daemon's file as the unit and `daemonDetails` as the rows. For `loom-fallback` it warns,
 *   naming the state folder `serviceEnvironment` pins, then continues. For a non-root `uninstall`
 *   it reads the login-session agent's pinned state folder with `installedUnitVariables` before
 *   continuing, and names it after Loom's child succeeds (see `routeServiceChild`); when that file is
 *   missing or cannot be read, it says it found no pinned folder and names none. For
 *   `needs-root` and `root-without-daemon` it throws.
 * - Linux: `install` as root, user ID 0, throws `RunsAsRootError`, the error `serve` gives, before
 *   Loom acts, since the unit would run the Agent as root. Otherwise it continues the chain, and
 *   after Loom's `install` succeeds runs `ensureLingering`.
 */
const middleware: Middleware<typeof launchDaemon> = async ({
  command,
  host,
  next: continueChain,
  request,
}) => {
  if (
    request !== null &&
    command.path[0] === 'service' &&
    (host.platform === 'darwin' || host.platform === 'linux')
  ) {
    throw new Error('not implemented');
  }
  await continueChain();
};

export default middleware;
