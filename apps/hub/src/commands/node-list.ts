import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { listNodes } from '../actions/node-list.js';
import type { ListedNode } from '../actions/node-list.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';

export const nodeListCommand = new Command('list', {
  description:
    'List every identity the Fleet configuration declares, the Hub has paired, or a pending pairing request names. A machine is a Node once its Agent has reported, and a Satellite until then. For each identity, show its state (pending, paired, reported, ready, to pair again, or revoked), whether a pending pairing request names it, when the Hub last received a report, whether the Hub has marked it behind, and where an update to the version of the Hub stands when it is under way, waits for the Node, or needs the operator, without calling its Agent. The list is written to stdout as JSON.',
})
  .options(fleetOption)
  .options(databaseOption)
  .rows<ListedNode>({ views: { json: json() } })
  .action(listNodes);
