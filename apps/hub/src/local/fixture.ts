import type { AgentCalls } from '@handspike/service/hub-connections.js';
import { onTestFinished } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { pushLockFolder } from '../apply/push-lock.js';
import { openDatabase } from '../database/open.js';
import { inventoryRefresher } from '../inventory/refresh.js';
import type { Recovery } from '../network/recovery.js';
import { procedureRunner } from '../procedures/runner.js';
import { requestHandlers } from '../requests/requests.js';
import type { ServedRequests } from '../requests/requests.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import { operatorUpdate } from '../update/operator.js';
import type { UpdateRunner } from '../update/runner.js';
import { localApp } from './app.js';
import { claimServeFolder, listenLocally } from './listener.js';

// The serving Hub's local socket for a command's tests, built from the parts `serve` builds it
// from, over the test's database, without the Hub's TLS listener. It stops when the test finishes.

export type LocalHubForTest = {
  /** The CLI's requests the socket's plan and apply are made through. */
  readonly requests: ServedRequests;
  /** What the serving Hub warned of. */
  readonly warnings: readonly string[];
  readonly stop: () => Promise<void>;
};

const now = (): string => new Date().toISOString();

/**
 * Serves the local socket of the database at `databasePath`, which must exist, as `serve` would
 * with the Fleet configuration `checkout`, with `runner` for `node update`, one that brings no Node
 * when none is given, and with `calls` for the Agent connections, through which every push,
 * withdrawal, status call and inventory refresh goes; with none given, no Node has a connection
 * open for calls. `version` stands for the Hub's own.
 */
export function serveLocallyForTest(
  databasePath: string,
  settings: {
    readonly recovery?: Recovery;
    readonly verify?: Recovery['verify'];
    readonly checkout?: string;
    readonly runner?: Pick<UpdateRunner, 'bring'>;
    readonly calls?: AgentCalls;
    readonly version?: string;
  } = {},
): LocalHubForTest {
  const version = settings.version ?? Package.version;
  const database = openDatabase(databasePath);
  const claimed = claimServeFolder(databasePath);
  const calls =
    settings.calls ??
    scriptedCalls({
      answer: () => ({ kind: 'not-reached', reason: 'No Node has an Agent connection.' }),
      open: () => false,
      version,
    });
  const warnings: string[] = [];
  const warn = (message: string) => {
    warnings.push(message);
  };
  const pushLocks = pushLockFolder(databasePath);
  const pusher = runPusher({ calls, database, now, version });
  const procedures = procedureRunner({
    checkout: settings.checkout,
    database,
    now,
    pollMs: 5,
    pushLocks,
    pusher,
    version,
    warn,
  });
  const requests = requestHandlers({
    checkout: settings.checkout,
    database,
    now,
    pushLocks,
    pusher,
    recovery: settings.recovery,
    warn,
  });
  const runner = settings.runner ?? {
    bring: async () => ({ kind: 'skipped', reason: 'stopped' }) as const,
  };
  const listener = listenLocally(
    claimed.socket,
    localApp({
      inventory: inventoryRefresher(database, calls),
      requests: requests.operator,
      startProcedure: procedures.start,
      startRollback: procedures.startRollback,
      update: operatorUpdate(database, runner, version),
      verify: settings.verify,
      version,
      warn,
    }).fetch,
  );
  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    await Promise.all([requests.stop(), procedures.stop()]);
    await listener.close();
    database.close();
    claimed.release();
  };
  onTestFinished(stop);
  return { requests, stop, warnings };
}
