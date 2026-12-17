import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { verifyNetwork } from '../actions/node-verify-network.js';
import type { Recovery } from '../network/recovery.js';
import { databaseOption } from './database-option.js';

export const identityOption = {
  description:
    'The local SSH identity file for an approved administrator access route. The key stays on the Hub.',
  type: 'string',
} as const;

export const verifyNetworkCommand = new Command('verify-network', {
  description:
    'After repairing a held Node, check a new Agent connection, capture current state and check any managed SSH login. The Node waits for approval of a new plan.',
})
  .argument('node', {
    description: 'The paired Node identity.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .option('identity-file', identityOption)
  .options(databaseOption)
  .result<Awaited<ReturnType<Recovery['verify']>>>({ views: { json: json() } })
  .action(verifyNetwork);
