import { resolve } from 'node:path';

import { nodeName } from '@handspike/api/connection.js';
import type { InventoryAnswer } from '@handspike/api/inventory.js';
import { readInventory } from '@handspike/service/operator.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';

export const inventoryCommand = new Command('inventory', {
  description: 'Read dated observations for a configured recipe across the fleet.',
  extensions: [
    mcpCommand({ annotations: { destructive: false, openWorld: true, readOnly: false } }),
  ],
})
  .option('state', { description: 'Private Hub directory.', required: true, type: 'string' })
  .option('recipe', {
    description: 'Recipe name in the Hub workspace.',
    required: true,
    type: 'string',
    validate: nodeName,
  })
  .option('refresh', {
    description: 'Run the trusted inventory task on connected, opted-in Nodes.',
    type: 'boolean',
  })
  .result<InventoryAnswer>({ views: { json: json() } })
  .action(async ({ host, options, out, signal }) => {
    await out.results(
      await readInventory(
        resolve(host.cwd, options.state),
        options.recipe,
        options.refresh,
        signal,
      ),
    );
  });
