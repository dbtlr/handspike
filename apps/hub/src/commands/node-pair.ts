import { hubOriginOf, hubUrlSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { PairingBundleJson } from '@handspike/api/pairing-bundle.js';
import { Command } from '@loomcli/core';
import type { StandardSchemaV1 } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { pairNode } from '../actions/node.js';
import { databaseOption } from './database-option.js';

/** An Agent URL an operator gives, read as `--hub-url` is: an http or https origin and nothing more. */
export const agentUrlSchema: StandardSchemaV1<string, string> = {
  '~standard': {
    validate: (value) =>
      typeof value === 'string' && hubOriginOf(value) !== undefined
        ? { value }
        : {
            issues: [
              {
                message:
                  'Give the Agent URL as its scheme, host, and port only, such as http://node-a.example.com:7421.',
              },
            ],
          },
    vendor: 'handspike',
    version: 1,
  },
};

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
    validate: hubUrlSchema,
  })
  .option('agent-url', {
    description:
      "The origin at which the Hub reaches the Node's Agent to push runs, such as http://node-a.example.com:7421. Without it, the Hub pushes the Node no run.",
    type: 'string',
    validate: agentUrlSchema,
  })
  .options(databaseOption)
  .result<PairingBundleJson>({ views: { json: json() } })
  .action(pairNode);
