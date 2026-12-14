import { agentUrlSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';

import { approveNode } from '../actions/node.js';
import { databaseOption } from './database-option.js';

export const nodeApproveCommand = new Command('approve', {
  description:
    "Approve the pending pairing request of a Node whose signature the pairing code makes, which pairs the Node. Bring the code from the machine where the Agent's pair shows it.",
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .option('code', {
    description:
      "The pairing code the Agent's pair shows, such as K7QM-D2XP-0A9R-TNCH. Case, hyphens and spaces do not matter.",
    required: true,
    type: 'string',
  })
  .option('replace', {
    description:
      'Replace the pairing of a Node that is paired, ending its earlier credentials and closing its Agent connection.',
    type: 'boolean',
  })
  .option('agent-url', {
    description:
      "The origin at which the Hub reaches the Node's Agent to push runs, such as http://node-a.example.com:7421. Without it, the Hub calls the Agent never and pushes it no run.",
    type: 'string',
    validate: agentUrlSchema,
  })
  .options(databaseOption)
  .action(approveNode);
