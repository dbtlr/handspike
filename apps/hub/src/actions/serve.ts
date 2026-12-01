import { once } from 'node:events';
import { chmod } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

import { EX_CONFIG, EX_USAGE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type { serveCommand } from '../commands/serve.js';
import { databaseReadiness, openDatabase } from '../database/open.js';
import { hubApp } from '../http/app.js';

/** Neither `XDG_STATE_HOME` nor `HOME` names a folder to keep the database in. */
export class NoStateFolderError extends FatalError {
  static override readonly code = 'no-state-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'The Hub cannot find a folder for its database: XDG_STATE_HOME and HOME are both unset or not absolute paths. Set one of them, or pass --database with the database file.',
    );
    this.name = 'NoStateFolderError';
  }
}

/** The `--listen` value is not `host:port`. */
export class InvalidListenError extends FatalError {
  static override readonly code = 'invalid-listen';
  static override readonly exitCode = EX_USAGE;

  constructor(value: string) {
    super(
      `The listen address ${JSON.stringify(value)} is not host:port with a port from 0 to 65535, such as 127.0.0.1:7420 or [::1]:7420.`,
    );
    this.name = 'InvalidListenError';
  }
}

/** The address the Hub listens on when neither `--listen` nor `HANDSPIKE_HUB_LISTEN` is given. */
export const defaultListen = '127.0.0.1:7420';

const usable = (value: string | undefined): value is string =>
  value !== undefined && value !== '' && isAbsolute(value);

/**
 * Where the database lives when `--database` is not given: `handspike-hub/hub.db` under
 * `XDG_STATE_HOME`, else under `HOME/.local/state`. A variable that is unset, empty, or not an
 * absolute path is skipped.
 */
export function defaultDatabasePath(env: Readonly<Record<string, string | undefined>>): string {
  const { HOME: home, XDG_STATE_HOME: state } = env;
  if (usable(state)) {
    return join(state, 'handspike-hub', 'hub.db');
  }
  if (usable(home)) {
    return join(home, '.local', 'state', 'handspike-hub', 'hub.db');
  }
  throw new NoStateFolderError();
}

/** Splits `host:port`, with an IPv6 host in brackets. */
export function parseListen(value: string): { hostname: string; port: number } {
  const match = /^(?:\[([^\]]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(value);
  const hostname = match?.[1] ?? match?.[2];
  const port = Number(match?.[3]);
  if (hostname === undefined || port > 65_535) {
    throw new InvalidListenError(value);
  }
  return { hostname, port };
}

// Resolves when the run is told to stop.
async function untilAborted(signal: AbortSignal): Promise<void> {
  if (!signal.aborted) {
    await once(signal, 'abort');
  }
}

/**
 * Opens the database, which migrates it, serves the Hub's HTTP API over it, and stops both when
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
  const databasePath =
    options.database === undefined
      ? defaultDatabasePath(host.env)
      : resolve(host.cwd, options.database);
  const database = openDatabase(databasePath);
  try {
    if (options.database === undefined) {
      // The default folder is the Hub's own, but when it is the folder of the service's log,
      // `service install` creates it first under the umask, so the Hub closes it to other accounts
      // here. With XDG_STATE_HOME set, the log's folder under the home stays as the install made it.
      await chmod(dirname(databasePath), 0o700);
    }
    const app = hubApp({
      readiness: () => databaseReadiness(database),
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
