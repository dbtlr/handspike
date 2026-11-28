import type { Change } from '@handspike/engine/plan/types.js';
import { providerIds } from '@handspike/engine/providers/index.js';
import { Command } from '@loomcli/core';
import { table } from '@loomcli/plugins/table';
import { oneOf } from '@loomcli/validators';

import { planHost } from '../actions/plan.js';

/** A change as plan shows it: without its file's text or its operation, whose inputs can hold a declared secret. */
export type PlanRow = Omit<Change, 'file' | 'op'>;

export const planCommand = new Command('plan', {
  description: 'Show what apply would change on a host. Changes nothing.',
})
  .option('host', { type: 'string', description: 'The host to plan. Defaults to this machine.' })
  .option('only', {
    type: 'string',
    multiple: true,
    validate: oneOf(providerIds),
    description: 'Plan only this provider. Repeat for several.',
  })
  .option('from-state', {
    type: 'boolean',
    description: 'Plan against the last capture in state/ instead of observing the host now.',
  })
  .option('diff', {
    type: 'boolean',
    description: 'Also print a diff for every owned file that would change.',
  })
  .rows<PlanRow>({
    views: {
      table: table({
        columns: [
          { key: 'provider', header: 'PROVIDER' },
          { key: 'action', header: 'ACTION' },
          { key: 'item', header: 'ITEM' },
          { key: 'detail', header: 'DETAIL' },
        ],
      }),
    },
  })
  .action(planHost);
