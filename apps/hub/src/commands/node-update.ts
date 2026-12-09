import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { updateNode } from '../actions/node-update.js';
import type { NodeUpdateResult } from '../actions/node-update.js';
import { buildsOption } from './builds-option.js';
import { databaseOption } from './database-option.js';
import { updateBoundOptions } from './update-options.js';

export const nodeUpdateCommand = new Command('update', {
  description:
    "Bring a Node's Agent and CLI to the Hub's version again (ADR-0040): the update call, then the reinstall over SSH. Run it once you have recovered a Node whose steps both failed. The Hub's service must be running, since a step succeeds on a report it records. The outcome is written to stdout as JSON.",
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .options(databaseOption)
  .options(buildsOption)
  .options(updateBoundOptions)
  .result<NodeUpdateResult>({ views: { json: json() } })
  .action(updateNode);
