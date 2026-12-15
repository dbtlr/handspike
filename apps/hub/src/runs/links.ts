import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { hubConnections } from '@handspike/service/hub-connections.js';
import type { HubConnections } from '@handspike/service/hub-connections.js';

import { settleRuns } from '../apply/apply.js';
import { takePushLock } from '../apply/push-lock.js';
import { agentConnections } from '../database/agent-connections.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import type { UpdateScheduler } from '../update/schedule.js';
import type { RunPusher } from './push.js';

// The serving Hub's Agent connections over its database (ADR-0051, ADR-0053, ADR-0054), which
// every call the Hub makes to an Agent travels over, and what the Hub does when one becomes open for
// calls. `serve` builds them, and so do the tests that stand the real Hub up against the real Agent.

/**
 * The Hub's Agent connections at `version` over `database`. A connection stays open only while the
 * Hub accepts the Agent credential it presented and holds the Hub credential its `hello` presented,
 * so revocation, replacement and a store reset close it by the next check and no call follows them
 * onto it. Each connection presents the Node's Hub credential in its
 * `hello`, read as it opens, and is recorded in the database as it opens, becomes open for calls,
 * and closes. `checkEvery` shortens the interval of the check for a test.
 */
export function agentLinks({
  checkEvery,
  database,
  now,
  onOpenForCalls,
  version,
}: {
  readonly database: Database;
  readonly now: () => string;
  readonly version: string;
  readonly onOpenForCalls?: (node: NodeIdentity) => void;
  readonly checkEvery?: number;
}): HubConnections {
  const credentials = nodeCredentials(database);
  const hubCredentialStore = hubCredentials(database);
  const connections = agentConnections(database);
  return hubConnections({
    accepts: (data) => {
      const caller = credentials.callerFor(data.credentialHash);
      return caller?.kind === 'agent' && caller.node === data.node;
    },
    ...(checkEvery === undefined ? {} : { checkEvery }),
    hubCredential: (node) => hubCredentialStore.get(node),
    ...(onOpenForCalls === undefined ? {} : { onOpenForCalls }),
    record: {
      closed: (connection) => connections.closed(connection, now()),
      opened: (connection, node) => connections.opened(connection, node, now()),
      ready: (connection) => connections.ready(connection, now()),
    },
    version,
  });
}

/**
 * What the serving Hub does when a Node's Agent connection becomes open for calls (ADR-0054), in
 * this order: it withdraws the Node's unanswered runs under the Node's push lock, as it does before
 * a push, holding as unanswered a run a pusher that died left pending, and skipping the withdrawal
 * while a push holds the lock, since that pusher withdraws first; then it starts the steps of
 * ADR-0040 for the Node when it is not known to be at the Hub's version, under the rules of a
 * sweep, which still hold a Node for an operator. It resolves once both ended, never rejects, and
 * warns of what failed, so nothing throws into the connection.
 */
export function afterOpenForCalls({
  database,
  now,
  pushLocks,
  pusher,
  updates,
  warn,
}: {
  readonly database: Database;
  readonly now: () => string;
  /** The folder of the Nodes' push locks. */
  readonly pushLocks: string;
  readonly pusher: RunPusher;
  readonly updates: Pick<UpdateScheduler, 'afterOpenForCalls'>;
  readonly warn: (message: string) => void;
}): (node: NodeIdentity) => Promise<void> {
  return async (node) => {
    try {
      const lock = takePushLock(pushLocks, node);
      if (lock !== undefined) {
        try {
          await settleRuns({ database, now, pusher }, node);
        } finally {
          lock.release();
        }
      }
    } catch (error) {
      warn(`The Hub could not withdraw the unanswered runs of ${node}: ${why(error)}`);
    }
    try {
      await updates.afterOpenForCalls(node);
    } catch (error) {
      warn(`The Hub could not start the steps for ${node}: ${why(error)}`);
    }
  };
}

// A thrown value as one phrase.
function why(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
