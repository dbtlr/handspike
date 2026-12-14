import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { showInventory } from '../actions/node-inventory.js';
import type { StoredInventory } from '../database/inventory.js';
import { databaseOption } from './database-option.js';

export const nodeInventoryCommand = new Command('inventory', {
  description:
    'Print the latest inventory of a paired Node as JSON. Without --refresh the Hub reads its database without contacting the Agent.',
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .option('refresh', {
    description:
      'Have the Hub serving the database (handspike-hub serve) ask the Agent to inspect now, and wait for it to record the result.',
    type: 'boolean',
  })
  .options(databaseOption)
  .result<StoredInventory>({ views: { json: json() } })
  .action(showInventory);
