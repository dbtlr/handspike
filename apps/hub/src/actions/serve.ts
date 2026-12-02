import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { parseListen } from '@handspike/service/listen.js';
import { defaultStateFolder } from '@handspike/service/state-folder.js';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { serveCommand } from '../commands/serve.js';
import { authenticateWith, nodeCredentials } from '../database/credentials.js';
import { databaseReadiness, openDatabase } from '../database/open.js';
import { reportRecorder } from '../database/reports.js';
import { runStore } from '../database/runs.js';
import { hubApp } from '../http/app.js';

/** The address the Hub listens on when neither `--listen` nor `HANDSPIKE_HUB_LISTEN` is given. */
export const defaultListen = '127.0.0.1:7420';

/**
 * Where the database lives when `--database` is not given: `hub.db` in the Hub's state folder,
 * `handspike-hub` under `XDG_STATE_HOME`, else under `HOME/.local/state`.
 */
export function defaultDatabasePath(env: Readonly<Record<string, string | undefined>>): string {
  return join(defaultStateFolder(env, { folder: 'handspike-hub', option: '--database' }), 'hub.db');
}

/**
 * The database a command opens: `given`, the `--database` value, read from the run's working
 * folder when relative, else `defaultDatabasePath(host.env)`.
 */
export function databasePathFrom(
  host: Readonly<{ cwd: string; env: Readonly<Record<string, string | undefined>> }>,
  given: string | undefined,
): string {
  return given === undefined ? defaultDatabasePath(host.env) : resolve(host.cwd, given);
}

// Resolves when the run is told to stop.
async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * Opens the database, which migrates it, holds every run whose push has no recorded outcome as
 * unanswered, serves the Hub's HTTP API over it, and stops both when
 * the run's signal aborts. A relative `--database` is read from the run's working folder. Stopping
 * closes every open connection at once, so a request that never finishes arriving cannot hold the
 * Hub past its shutdown budget.
 */
export const serveHub: ActionHandler<typeof serveCommand> = async ({
  host,
  options,
  out,
  signal,
}) => {
  const { hostname, port } = parseListen(options.listen);
  const databasePath = databasePathFrom(host, options.database);
  const database = openDatabase(databasePath);
  try {
    if (options.database === undefined) {
      // The default folder is the Hub's own, but when it is the folder of the service's log,
      // `service install` creates it first under the umask, so the Hub closes it to other accounts
      // here. With XDG_STATE_HOME set, the log's folder under the home stays as the install made it.
      await chmod(dirname(databasePath), 0o700);
    }
    // A run recorded before a push that never recorded its outcome may have reached the Agent, so
    // the Hub holds it as unanswered and withdraws it before it next pushes to that Node (ADR-0044).
    runStore(database).holdPendingAsUnanswered(new Date().toISOString());
    const app = hubApp({
      authenticate: authenticateWith(nodeCredentials(database)),
      readiness: () => databaseReadiness(database),
      recordReport: reportRecorder(database, () => new Date().toISOString()),
      version: Package.version,
    });
    const server = Bun.serve({ fetch: app.fetch, hostname, port });
    try {
      await out.info(`Listening on ${server.hostname}:${server.port}, database ${databasePath}.`);
      await untilAborted(signal);
    } finally {
      await server.stop(true);
    }
  } finally {
    database.close();
  }
};
