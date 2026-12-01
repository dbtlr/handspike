import { EX_NOPERM, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { serveCommand } from '../commands/serve.js';

/**
 * The address the Agent listens on when neither `--listen` nor `HANDSPIKE_AGENT_LISTEN` is given:
 * the loopback, one port above the Hub's default, so a Hub and an Agent on one Node do not collide.
 * Serving at the Node's identity (ADR-0033) waits for the Agent to check the Hub's credential.
 */
export const defaultListen = '127.0.0.1:7421';

/**
 * `serve`, or `service install` on Linux, was started as root. The Agent runs as the account it
 * manages, never as root (ADR-0033).
 */
export class RunsAsRootError extends FatalError {
  static override readonly code = 'runs-as-root';
  static override readonly exitCode = EX_NOPERM;

  constructor() {
    super(
      'The Agent never runs as root. Run handspike-agent as the account it manages, which also installs its service to run as that account.',
    );
    this.name = 'RunsAsRootError';
  }
}

/**
 * Serves the Agent until the run's signal aborts, in the Hub's shape (`apps/hub/src/actions/serve.ts`),
 * in this order, so nothing in the state folder is read or changed before the folder is checked and
 * locked:
 *
 * 1. Refuses to run as root, user ID 0, with `RunsAsRootError`.
 * 2. Parses `--listen` with `parseListen` of `@handspike/service/listen.js`, so a
 *    bad address fails before anything is touched.
 * 3. Resolves the state folder: `--state` against the run's working folder, else
 *    `defaultStateFolder(host.env, 'handspike-agent')` of `@handspike/service/state-folder.js`.
 * 4. Makes and checks it with `prepareStateFolder`: refused when another account could replace it
 *    or a folder above it, or when it is not the Agent's own, and set to mode 0700. Every later step
 *    uses the paths it returns, built from the folder's resolved path.
 * 5. Takes the folder's lock with `lockStateFolder`, so a second Agent fails here and touches
 *    nothing. The lock is held until the process ends.
 * 6. Removes leftover temporary files with `removeLeftovers`.
 * 7. Reads the credential store, so an unreadable store stops the start before the log is opened or
 *    anything is moved aside.
 * 8. Asks the installed Agent binary and the installed CLI for their versions, each within
 *    `versionQueryTimeoutMs`, killing one that passes it, and settles the update record with
 *    `settleAtStart`, which gives the
 *    completed attempts every report names. When it completed one now, the Agent reports promptly
 *    (ADR-0041).
 * 9. Opens the state-shift log with `openLocalLog`, which may move an unreadable or later log aside
 *    and start a new one with a new log identity.
 * 10. Picks a new instance identity for this process.
 * 11. Serves `agentApp` with `Bun.serve`, its `maxRequestBodySize` `Number.MAX_SAFE_INTEGER`, since
 *     the update call bounds its body by its manifest (`@handspike/api/update.js`) and every other
 *     path that reads a body bounds its own. It says on one line the address, the state folder, the
 *     instance identity, and the log identity, adding where an old log was moved when it was.
 * 12. On abort, stops the server, closing every open connection at once, then closes the log and
 *     releases the lock.
 */
export const serveAgent: ActionHandler<typeof serveCommand> = () => {
  throw new FatalError('The Agent service is not built yet.');
};
