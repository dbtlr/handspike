import { Command } from '@loomcli/core';

import { nodePairCommand } from './node-pair.js';
import { nodeRevokeCommand } from './node-revoke.js';

/**
 * The Nodes the Hub trusts (ADR-0042). Until a request carries them (ADR-0014), pairing and
 * revocation are commands of the Hub's own command line, run on the Hub's machine.
 */
export const nodeCommand = new Command('node', {
  description: 'Pair and revoke the Nodes the Hub trusts.',
})
  .command(nodePairCommand)
  .command(nodeRevokeCommand);
