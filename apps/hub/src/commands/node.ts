import { Command } from '@loomcli/core';

import { nodeAdoptCommand } from './node-adopt.js';
import { nodeApplyCommand } from './node-apply.js';
import { nodePairCommand } from './node-pair.js';
import { nodePlanCommand } from './node-plan.js';
import { nodeRevokeCommand } from './node-revoke.js';
import { nodeUpdateCommand } from './node-update.js';

/**
 * The Nodes the Hub trusts (ADR-0042). Until a request carries them (ADR-0014), pairing and
 * revocation are commands of the Hub's own command line, run on the Hub's machine.
 */
export const nodeCommand = new Command('node', {
  description: 'Adopt, pair, revoke, and update the Nodes the Hub trusts.',
})
  .command(nodeAdoptCommand)
  .command(nodeApplyCommand)
  .command(nodePairCommand)
  .command(nodePlanCommand)
  .command(nodeRevokeCommand)
  .command(nodeUpdateCommand);
