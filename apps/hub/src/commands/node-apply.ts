import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planDigestSchema } from '@handspike/api/requests.js';
import { source, sudoOption } from '@handspike/service/sudo.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { applyForNode } from '../actions/node-apply.js';
import type { NodeApplyResult } from '../actions/node-apply.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';

export const nodeApplyCommand = new Command('apply', {
  description:
    "Push the Hub's plan for a Node to its Agent, and follow the run until it ends. It prints the plan and asks first, unless --yes is given. A Node left behind, by a run that did not complete or that the Hub could not push, is pushed again at a later report from it, but only by a Hub serving with its Fleet configuration checkout (serve --fleet); without one, apply again. An operation held back because the Agent lacks its formula is not sent, and the command then exits non-zero; it is sent once the Agent holds the formula. The run's record, without any operation's inputs, is written to stdout as JSON.",
  uses: [source],
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(fleetOption)
  .options(databaseOption)
  .option('digest', {
    description: 'Push only the plan with this digest.',
    type: 'string',
    validate: planDigestSchema,
  })
  .option('sudo-stdin', sudoOption)
  .option('yes', { description: 'Push without asking.', short: 'y', type: 'boolean' })
  .result<NodeApplyResult>({ views: { json: json() } })
  .action(applyForNode);
