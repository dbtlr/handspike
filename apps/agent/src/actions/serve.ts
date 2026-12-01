import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

import { newInstanceIdentity } from '@handspike/api/identity.js';
import { parseListen } from '@handspike/service/listen.js';
import { FatalError } from '@loomcli/core';
import type { ActionHandler, Host } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { serveCommand } from '../commands/serve.js';
import { agentApp } from '../http/app.js';
import { daemonPath } from '../launch-daemon/plist.js';
import {
  LoginSessionBesideDaemonError,
  loginSessionUnit,
  RunsAsRootError,
  unitMarkerVariable,
} from '../serve-rules.js';
import { serviceLabel } from '../service.js';
import { pairingOf, readCredentials } from '../state/credentials.js';
import {
  lockStateFolder,
  prepareStateFolder,
  removeLeftovers,
  stateFolderFrom,
} from '../state/folder.js';
import type { AgentStatePaths, StateLock } from '../state/folder.js';
import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { settleAtStart } from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';

/**
 * Serves the Agent until the run's signal aborts, in the Hub's shape (`apps/hub/src/actions/serve.ts`),
 * in this order, so nothing in the state folder is read or changed before the folder is checked and
 * locked:
 *
 * 1. Refuses to run as root, user ID 0, with `RunsAsRootError`.
 * 2. Refuses with `LoginSessionBesideDaemonError` when the login-session agent started it, its
 *    environment setting `HANDSPIKE_AGENT_UNIT=login-session`, and the LaunchDaemon's file,
 *    `daemonPath(serviceLabel)`, exists. That file is root's and readable by every account, outside
 *    the account's home.
 * 3. Parses `--listen` with `parseListen` of `@handspike/service/listen.js`, so a
 *    bad address fails before anything is touched.
 * 4. Resolves the state folder: `--state` against the run's working folder, else
 *    `defaultAgentStateFolder(host.env)` of `../service.js`.
 * 5. Makes and checks it with `prepareStateFolder`: refused when another account could replace it
 *    or a folder above it, or when it is not the Agent's own, and set to mode 0700. Every later step
 *    uses the paths it returns, built from the folder's resolved path.
 * 6. Takes the folder's lock with `lockStateFolder`, so a second Agent fails here and touches
 *    nothing. The lock is held until the process ends.
 * 7. Removes leftover temporary files with `removeLeftovers`.
 * 8. Reads the credential store, so an unreadable store stops the start before the log is opened or
 *    anything is moved aside. The pairing it holds, or none, decides which Hub credential the
 *    Agent accepts until it stops: pairing again takes effect at the next start (ADR-0042).
 * 9. Settles the update record with `settleAtStart`, which clears `incoming/` and `staged/` and
 *    gives the completed attempts every report names. It asks no installed binary its version yet:
 *    where the Agent finds the installed CLI is settled with the update call (HSPK-67), and until
 *    then the CLI states no version, so every expected attempt is discarded, never completed.
 *    Asking the Agent binary could not change that, so it is not asked either.
 * 10. Opens the state-shift log with `openLocalLog`, which may move an unreadable or later log aside
 *     and start a new one with a new log identity.
 * 11. Picks a new instance identity for this process.
 * 12. Serves `agentApp` with `Bun.serve`, its `maxRequestBodySize` `Number.MAX_SAFE_INTEGER`, since
 *     the update call bounds its body by its manifest (`@handspike/api/update.js`) and every other
 *     path that reads a body bounds its own. It says on one line the address, the state folder, the
 *     Node it is paired as or that it is not paired, the instance identity, and the log identity,
 *     adding where an old log was moved when it was. The line names no credential.
 * 13. On abort, stops the server, closing every open connection at once, then closes the log and
 *     releases the lock.
 */
export const serveAgent: ActionHandler<typeof serveCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const uid = runningAccount(host);
  if (host.env[unitMarkerVariable] === loginSessionUnit && (await daemonInstalled())) {
    throw new LoginSessionBesideDaemonError();
  }
  const { hostname, port } = parseListen(options.listen);
  const folder = stateFolderFrom(host, options.state, 'default');
  const platform = statePlatform(host.platform);
  const { lock, paths } = await takeStateFolder({
    folder,
    platform,
    uid,
    warn: (message) => out.warn(message),
  });
  let log: LocalLog | undefined;
  try {
    const pairing = pairingOf(readCredentials(paths.credentials));
    // Its result, the completed attempts and whether one completed now, is for the reports, which
    // are not built yet (HSPK-37).
    settleAtStart(paths, installedVersions, platform);
    const now = new Date().toISOString();
    log = openLocalLog({ now, paths, platform });
    const instance = newInstanceIdentity();
    const app = agentApp({
      instance,
      pairing,
      readiness: log.readiness,
      version: Package.version,
    });
    const server = Bun.serve({
      fetch: app.fetch,
      hostname,
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      port,
    });
    try {
      const { identity } = log;
      const moved =
        identity.createdAt === now && identity.origin.kind !== 'first-start'
          ? `, the old log moved to ${join(paths.movedAside, identity.origin.movedAside)}`
          : '';
      const paired =
        pairing === undefined
          ? 'not paired, so it refuses every call but health'
          : `Node ${pairing.node}`;
      await out.info(
        `Listening on ${server.hostname}:${server.port}, state folder ${paths.folder}, ${paired}, instance ${instance}, log ${identity.identity}${moved}.`,
      );
      await untilAborted(signal);
    } finally {
      await server.stop(true);
    }
  } finally {
    log?.close();
    lock.release();
  }
};

// Whether the LaunchDaemon's file exists. It is root's and outside the account's home.
async function daemonInstalled(): Promise<boolean> {
  try {
    await access(daemonPath(serviceLabel));
    return true;
  } catch {
    return false;
  }
}

// Resolves when the run is told to stop.
async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * The user ID the Agent runs as, from the run's host. Throws `RunsAsRootError` for root, user ID 0,
 * and a `FatalError` on a system without user IDs, where the Agent cannot check its state folder's
 * owner.
 */
export function runningAccount(host: Pick<Host, 'uid'>): number {
  if (host.uid === undefined) {
    throw new FatalError('The Agent runs only on a system with user IDs, such as Linux or macOS.');
  }
  if (host.uid === 0) {
    throw new RunsAsRootError();
  }
  return host.uid;
}

/**
 * The platform as the state code takes it. That code tells only darwin, whose flush to the media
 * differs, apart from the rest, which all flush with `fsync`.
 */
export function statePlatform(platform: string): NodeJS.Platform {
  return platform === 'darwin' ? 'darwin' : 'linux';
}

/**
 * Makes, checks, and locks the state folder, then removes the temporary files a crash left: steps
 * 5 to 7 of `serveAgent`, which `expect-attempt` takes too. Logs a warning for each folder above it
 * the check closed. The caller releases the lock.
 */
export async function takeStateFolder({
  folder,
  platform,
  uid,
  warn,
}: {
  readonly folder: string;
  readonly platform: NodeJS.Platform;
  readonly uid: number;
  readonly warn: (message: string) => Promise<void>;
}): Promise<{ readonly paths: AgentStatePaths; readonly lock: StateLock }> {
  const warnings: string[] = [];
  const paths = prepareStateFolder(folder, uid, platform, (message) => warnings.push(message));
  await Promise.all(warnings.map(async (warning) => warn(warning)));
  const lock = lockStateFolder(paths);
  try {
    removeLeftovers(paths);
  } catch (error) {
    lock.release();
    throw error;
  }
  return { lock, paths };
}

// The versions `settleAtStart` compares. Where the Agent finds its installed CLI is settled with
// the update call (HSPK-67); until then the CLI states no version, so every expected attempt is
// discarded, and the installed Agent binary is not asked either, since its answer changes nothing.
const installedVersions: InstalledVersions = {
  cli: undefined,
  installedAgent: undefined,
  running: Package.version,
};
