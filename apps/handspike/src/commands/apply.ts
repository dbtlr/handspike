import type { OperationResult } from '@handspike/engine/formula/formula.js';
import { providerIds } from '@handspike/engine/providers/index.js';
import { Command } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';
import { oneOf } from '@loomcli/validators';

import { applyHost } from '../actions/apply.js';

export const applyCommand = new Command('apply', {
  description: 'Change a host to match its layers. Shows the plan and asks first.',
})
  .option('host', {
    type: 'string',
    description: 'The host to apply to. Defaults to this machine.',
  })
  .option('only', {
    type: 'string',
    multiple: true,
    validate: oneOf(providerIds),
    description: 'Apply only this provider. Repeat for several.',
  })
  .option('yes', { type: 'boolean', short: 'y', description: 'Apply without asking.' })
  .rows<OperationResult>({
    views: {
      table: table({
        columns: [
          { key: 'status', header: 'RESULT' },
          { key: 'operation', header: 'OPERATION' },
          { key: 'detail', header: 'DETAIL' },
        ],
      }),
    },
  })
  .action(applyHost);
