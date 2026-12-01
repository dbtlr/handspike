import { hubOriginSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { PairingBundleJson } from '@handspike/api/pairing.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { pairNode } from '../actions/node.js';
import { databaseOption } from './database-option.js';

export const nodePairCommand = new Command('pair', {
  description:
    "Pair a Node, replacing any credentials it held, and write its pairing bundle to stdout as JSON for the Agent's pair command.",
})
  .argument('node', {
    description: 'The Node identity, a DNS label in lower case, such as node-a.',
    required: true,
    validate: nodeIdentitySchema,
  })
  .option('hub-url', {
    description:
      'The origin at which the Agent and the CLI reach the Hub, such as http://hub.example.com:7420.',
    env: 'HANDSPIKE_HUB_URL',
    required: true,
    type: 'string',
    validate: hubOriginSchema,
  })
  .options(databaseOption)
  .result<PairingBundleJson>({ views: { json: json() } })
  .action(pairNode);
