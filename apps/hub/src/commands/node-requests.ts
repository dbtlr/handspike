import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { listRequests } from '../actions/node.js';
import type { ListedPairingRequest } from '../actions/node.js';
import { databaseOption } from './database-option.js';

export const nodeRequestsCommand = new Command('requests', {
  description:
    'List the pending pairing requests: the number to refuse each by, its Node identity, when it arrived and expires, and what the Hub holds under that identity. The list is written to stdout as JSON.',
})
  .options(databaseOption)
  .rows<ListedPairingRequest>({ views: { json: json() } })
  .action(listRequests);
