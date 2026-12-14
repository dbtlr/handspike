import type { Inventory } from '@handspike/engine/inventory/schema.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { inspectNode } from '../actions/node-inspect.js';
import { databaseOption } from './database-option.js';

export const nodeInspectCommand = new Command('inspect', {
  description:
    'Inspect a machine over SSH as the bootstrap account and print its inventory as JSON. Installs nothing. Pins host keys beside the Hub database without opening it. The bootstrap password is read from standard input.',
})
  .stdin({ description: 'The bootstrap password, as one line.', required: true })
  .option('declaration', {
    description:
      'A JSON file with address, host_keys, bootstrap (its account), optional port and needs_facts, or a full adoption declaration.',
    required: true,
    type: 'string',
  })
  .options(databaseOption)
  .result<Inventory>({ views: { json: json() } })
  .action(inspectNode);
