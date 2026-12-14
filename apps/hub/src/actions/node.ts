import { hubOriginOf } from '@handspike/api/credential.js';
import { writePairingBundle } from '@handspike/api/pairing-bundle.js';
import type { ActionHandler } from '@loomcli/core';

import type { nodePairCommand } from '../commands/node-pair.js';
import type { nodeRevokeCommand } from '../commands/node-revoke.js';
import { nodeCredentials } from '../database/credentials.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom } from './serve.js';

/**
 * Pairs a Node (ADR-0042): makes its three credentials in one transaction, replacing any it held,
 * records the origin of its Agent when `--agent-url` gives one (ADR-0044), replacing any it held,
 * and emits its pairing bundle as the result, which a script pipes into the Agent's `pair`. The
 * bundle goes to stdout alone; the message on stderr names the Node and the Hub origin, never a
 * credential. The running Hub reads the database on every request, so it refuses the earlier
 * credentials at once.
 */
export const pairNode: ActionHandler<typeof nodePairCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  // The option's validator accepted it, so it names an origin.
  const hub = hubOriginOf(options['hub-url']) ?? options['hub-url'];
  const agentUrl = options['agent-url'];
  const agent = agentUrl === undefined ? undefined : (hubOriginOf(agentUrl) ?? agentUrl);
  try {
    const issued = nodeCredentials(database).pair(args.node, new Date().toISOString(), agent);
    await out.results(writePairingBundle({ ...issued, hubOrigin: hub, node: args.node }));
  } finally {
    database.close();
  }
  const reach =
    agent === undefined
      ? 'The Hub has no address for its Agent, so it pushes it no run.'
      : `The Hub reaches its Agent at ${agent}.`;
  await out.info(
    `Paired ${args.node} with the Hub at ${hub}. ${reach} Pipe the bundle to the Agent's pair command on the Node while the Agent is stopped.`,
  );
};

/**
 * Revokes a Node (ADR-0042): ends its three credentials at once, and keeps its recorded state and
 * the Hub's SSH access to it. Throws `UnknownNodeError` for a Node the Hub never paired.
 */
export const revokeNode: ActionHandler<typeof nodeRevokeCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  let outcome: 'revoked' | 'already-revoked';
  try {
    outcome = nodeCredentials(database).revoke(args.node, new Date().toISOString());
  } finally {
    database.close();
  }
  await out.info(
    outcome === 'revoked'
      ? `Revoked ${args.node}: the Hub refuses its Agent and CLI, and no longer calls its Agent.`
      : `${args.node} was already revoked; nothing changed.`,
  );
};
