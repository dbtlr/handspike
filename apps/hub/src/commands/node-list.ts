import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { listNodes } from '../actions/node-list.js';
import type { ListedNode } from '../actions/node-list.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';

export const nodeListCommand = new Command('list', {
  description:
    'List every identity the Fleet configuration declares or the Hub has paired. A machine is a Node once its Agent has reported, and a Satellite until then. For each identity, show the pairing status, when the Hub last received a report, and whether the Hub has marked it behind, without calling its Agent. The list is written to stdout as JSON.',
})
  .options(fleetOption)
  .options(databaseOption)
  .rows<ListedNode>({ views: { json: json() } })
  .action(listNodes);
