import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planDigestSchema } from '@handspike/api/requests.js';
import { approveJobsOption, source, sudoOption } from '@handspike/service/sudo.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { applyForNode } from '../actions/node-apply.js';
import type { NodeApplyResult } from '../actions/node-apply.js';
import { databaseOption } from './database-option.js';
import { identityOption } from './node-verify-network.js';

export const nodeApplyCommand = new Command('apply', {
  description:
    "Push the Hub's plan for a Node to its Agent, and follow the run until it ends. The Hub serving the database (handspike-hub serve) plans from its Fleet configuration checkout (serve --fleet) and pushes, so it must be running. It prints the plan and asks first, unless --yes is given. Network changes and recovery require --digest even with --yes. A later report can resume routine work outside a network hold. Attended operations like job changes require another apply. A missing formula holds the affected operation and the command exits non-zero. The run's record, without any operation's inputs, is written to stdout as JSON.",
  uses: [source],
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(databaseOption)
  .option('identity-file', identityOption)
  .option('digest', {
    description: 'Push only the plan with this digest.',
    type: 'string',
    validate: planDigestSchema,
  })
  .option('sudo-stdin', sudoOption)
  .option('yes', { description: 'Push without asking.', short: 'y', type: 'boolean' })
  .option('approve-jobs', approveJobsOption)
  .requires('approve-jobs', 'digest')
  .result<NodeApplyResult>({ views: { json: json() } })
  .action(applyForNode);
