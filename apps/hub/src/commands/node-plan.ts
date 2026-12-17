import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { approveJobsOption, previewSudoOption } from '@handspike/service/sudo.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { planForNode } from '../actions/node-plan.js';
import type { NodePlanResult } from '../actions/node-plan.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';
import { identityOption } from './node-verify-network.js';

export const nodePlanCommand = new Command('plan', {
  description:
    "Show what the Hub would change on a Node: each change its configuration makes, what the Hub cannot apply, the operations it would send, and the operations it holds back, with why. Supply --identity-file for an administrator SSH check after a network change. Plan pushes nothing and records nothing about the Node. The plan, without any operation's inputs, is written to stdout as JSON.",
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(fleetOption)
  .options(databaseOption)
  .option('identity-file', identityOption)
  .option('sudo', previewSudoOption)
  .option('approve-jobs', approveJobsOption)
  .result<NodePlanResult>({ views: { json: json() } })
  .action(planForNode);
