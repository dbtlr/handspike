import type { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';

import { adoptionLockFolder } from '../adoption/adopt.js';
import { adoptionFormulas } from '../adoption/formulas.js';
import { hubKey } from '../adoption/hub-key.js';
import type { HubKey } from '../adoption/hub-key.js';
import { pushLockFolder } from '../apply/push-lock.js';
import { sshConnect } from '../ssh/connect.js';
import type { SshHost } from '../ssh/transport.js';
import { buildsFolderFrom, hubBuilds } from './builds.js';
import { sshReinstall } from './reinstall.js';
import { updateRunner } from './runner.js';
import type { UpdateRunner } from './runner.js';

// The update runner as the serving Hub runs it, for its schedule and for `node update` (ADR-0054):
// over the Hub's database, its builds folder, its SSH material beside the database, and its locks,
// with the reinstall of step 2 over SSH.

export type HubUpdateRunnerSettings = {
  readonly host: SshHost;
  readonly database: Database;
  readonly databasePath: string;
  /** The `--builds` value, or undefined for the folder beside the database. */
  readonly builds: string | undefined;
  /** The bounds of step 1 and step 2, in seconds. */
  readonly updateCallBound: number;
  readonly reinstallBound: number;
  readonly version: string;
  readonly now: () => string;
};

/** The folder of the Nodes' update locks: beside the push locks, in the Hub's state folder. */
export const updateLockFolder = (databasePath: string): string =>
  join(dirname(pushLockFolder(databasePath)), 'update');

export function hubUpdateRunner(settings: HubUpdateRunnerSettings): UpdateRunner {
  const { database, databasePath, host, now, version } = settings;
  const builds = hubBuilds(buildsFolderFrom(host, settings.builds, databasePath), version);
  const sshFolder = join(dirname(databasePath), 'ssh');
  let key: Promise<HubKey> | undefined;
  return updateRunner({
    builds,
    database,
    now,
    pushLocks: pushLockFolder(databasePath),
    reinstall: sshReinstall({
      adoptionLocks: adoptionLockFolder(databasePath),
      builds,
      connect: sshConnect(host),
      connectionsFolder: join(sshFolder, 'c'),
      database,
      formulas: adoptionFormulas,
      hubKey: async () => {
        key ??= hubKey(host, sshFolder);
        return key;
      },
      knownHostsFile: join(sshFolder, 'known_hosts'),
      now,
      version,
    }),
    reinstallBoundMs: settings.reinstallBound * 1000,
    updateCallBoundMs: settings.updateCallBound * 1000,
    updateLocks: updateLockFolder(databasePath),
    version,
  });
}
