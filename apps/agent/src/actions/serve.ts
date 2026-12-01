import { FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { serveCommand } from '../commands/serve.js';

/**
 * The address the Agent listens on when neither `--listen` nor `HANDSPIKE_AGENT_LISTEN` is given:
 * the loopback, one port above the Hub's default, so a Hub and an Agent on one Node do not collide.
 * Serving at the Node's identity (ADR-0033) waits for the Agent to check the Hub's credential.
 */
export const defaultListen = '127.0.0.1:7421';

/**
 * Serves the Agent until the run's signal aborts, in the Hub's shape (`apps/hub/src/actions/serve.ts`):
 *
 * 1. Parses `--listen` with the Hub's `parseListen`, which moves to the shared service package, so
 *    a bad address fails before anything is opened.
 * 2. Resolves the state folder: `--state` against the run's working folder, else
 *    `defaultStateFolder(host.env)`. A default folder is set to mode 0700, as the Hub's is.
 * 3. Reads the credential store with `ensureCredentials`, before the log, so an unreadable store
 *    stops the start before any local state is moved aside.
 * 4. Opens the state-shift log with `openLocalLog`, which may move an unreadable or later log aside
 *    and start a new one with a new log identity.
 * 5. Picks a new instance identity for this process.
 * 6. Serves `agentApp` with `Bun.serve`, and says on one line the address, the state folder, the
 *    instance identity, and the log identity, adding where an old log was moved when it was.
 * 7. On abort, stops the server, closing every open connection at once, then closes the log.
 */
export const serveAgent: ActionHandler<typeof serveCommand> = () => {
  throw new FatalError('The Agent service is not built yet.');
};
