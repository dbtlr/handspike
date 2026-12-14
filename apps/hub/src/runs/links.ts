import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { hubConnections } from '@handspike/service/hub-connections.js';
import type { HubConnections } from '@handspike/service/hub-connections.js';

import { agentConnections } from '../database/agent-connections.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';

// The serving Hub's Agent connections over its database (ADR-0051, ADR-0053, ADR-0054), which
// every call the Hub makes to an Agent travels over. `serve` builds them, and so do the tests that
// stand the real Hub up against the real Agent.

/**
 * The Hub's Agent connections at `version` over `database`. A connection stays open only while the
 * Hub accepts the Agent credential it presented, so revocation and replacement close it by the next
 * check and no call follows them onto it. Each connection presents the Node's Hub credential in its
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
