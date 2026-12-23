import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';

import { revokeNode } from '../actions/node.js';
import { databaseOption } from './database-option.js';

export const nodeRevokeCommand = new Command('revoke', {
  description:
    "Revoke a Node's credentials at once, with the work they authorized, keeping its recorded state and the Hub's SSH access to it.",
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(databaseOption)
  .action(revokeNode);
