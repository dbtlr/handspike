import type { Database } from 'bun:sqlite';
import { dirname, join } from 'node:path';

import type { AgentCalls } from '@handspike/service/hub-connections.js';

import { adoptionLockFolder } from '../adoption/adopt.js';
import { adoptionFormulas } from '../adoption/formulas.js';
import { hubKey } from '../adoption/hub-key.js';
import type { HubKey } from '../adoption/hub-key.js';
import { pushLockFolder } from '../apply/push-lock.js';
import { sshConnect } from '../ssh/connect.js';
import type { SshHost } from '../ssh/transport.js';
import type { Builds } from './builds.js';
import { sshReinstall } from './reinstall.js';
import { updateRunner } from './runner.js';
import type { UpdateRunner } from './runner.js';

// The update runner as the serving Hub runs it, for its schedule and for `node update` (ADR-0054):
// over the Hub's database, its Agent connections, its builds folder, its SSH material beside the
// database, and its locks, with the reinstall of step 2 over SSH.

export type HubUpdateRunnerSettings = {
  readonly host: SshHost;
  readonly database: Database;
  readonly databasePath: string;
  /** The Hub's Agent connections, which the update call and the status call travel over. */
  readonly calls: AgentCalls;
  /** The Hub's builds at its own version. */
  readonly builds: Builds;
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
  const { builds, database, databasePath, host, now, version } = settings;
  const sshFolder = join(dirname(databasePath), 'ssh');
  let key: Promise<HubKey> | undefined;
  return updateRunner({
    builds,
    calls: settings.calls,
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
