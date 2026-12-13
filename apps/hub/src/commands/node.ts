import { Command } from '@loomcli/core';

import { nodeAdoptCommand } from './node-adopt.js';
import { nodeApplyCommand } from './node-apply.js';
import { nodeInspectCommand } from './node-inspect.js';
import { nodeInventoryCommand } from './node-inventory.js';
import { nodeListCommand } from './node-list.js';
import { nodePairCommand } from './node-pair.js';
import { nodePlanCommand } from './node-plan.js';
import { nodeRevokeCommand } from './node-revoke.js';
import { nodeUpdateCommand } from './node-update.js';

/**
 * Pairing and revocation determine whom the Hub trusts (ADR-0042). Until a request carries them,
 * they run on the Hub's own command line (ADR-0014).
 */
export const nodeCommand = new Command('node', {
  description: 'List and manage the Nodes the Fleet configuration declares or the Hub has paired.',
})
  .command(nodeAdoptCommand)
  .command(nodeApplyCommand)
  .command(nodeInspectCommand)
  .command(nodeInventoryCommand)
  .command(nodeListCommand)
  .command(nodePairCommand)
  .command(nodePlanCommand)
  .command(nodeRevokeCommand)
  .command(nodeUpdateCommand);
