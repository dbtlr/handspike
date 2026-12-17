import { Command } from '@loomcli/core';

import { nodeAccessCommand } from './node-access.js';
import { nodeActivityCommand } from './node-activity.js';
import { nodeAdoptCommand } from './node-adopt.js';
import { nodeApplyCommand } from './node-apply.js';
import { nodeApproveCommand } from './node-approve.js';
import { nodeInspectCommand } from './node-inspect.js';
import { nodeInventoryCommand } from './node-inventory.js';
import { nodeJobsCommand } from './node-jobs.js';
import { nodeListCommand } from './node-list.js';
import { nodePlanCommand } from './node-plan.js';
import { nodeRefuseCommand } from './node-refuse.js';
import { nodeRequestsCommand } from './node-requests.js';
import { nodeRevokeCommand } from './node-revoke.js';
import { nodeUpdateCommand } from './node-update.js';
import { verifyNetworkCommand } from './node-verify-network.js';

/**
 * Approving and refusing pairing requests, and revocation, determine whom the Hub trusts
 * (ADR-0053). They run on the Hub's own command line (ADR-0014).
 */
export const nodeCommand = new Command('node', {
  description: 'List and manage the Nodes the Fleet configuration declares or the Hub has paired.',
})
  .command(nodeAccessCommand)
  .command(nodeActivityCommand)
  .command(nodeAdoptCommand)
  .command(nodeApplyCommand)
  .command(nodeApproveCommand)
  .command(nodeInspectCommand)
  .command(nodeInventoryCommand)
  .command(nodeJobsCommand)
  .command(nodeListCommand)
  .command(nodePlanCommand)
  .command(nodeRefuseCommand)
  .command(nodeRequestsCommand)
  .command(nodeRevokeCommand)
  .command(nodeUpdateCommand)
  .command(verifyNetworkCommand);
