import { hubUrlSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';

import { pairAgent } from '../actions/pair.js';
import type { PairResult } from '../actions/pair.js';

export const pairCommand = new Command('pair', {
  description:
    "Pair this Node with the Hub while the Agent is stopped: take the Hub's trust anchor, send a pairing request, and show the pairing code an operator gives to handspike-hub node approve on the Hub. It waits until the Hub approves, and running it again takes up a pairing request it has not finished.",
})
  .option('hub', {
    description: "The Hub's URL, as https://host:port.",
    required: true,
    type: 'string',
    validate: hubUrlSchema,
  })
  .option('node', {
    description: 'The Node identity to pair this machine as.',
    required: true,
    type: 'string',
    validate: nodeIdentitySchema,
  })
  .option('wait', {
    description: 'Show the pairing code and exit without waiting for the approval.',
    polarity: 'negative',
    type: 'boolean',
  })
  .option('state', {
    description: 'The Agent state folder. Defaults to the one the installed service names.',
    type: 'string',
  })
  .result<PairResult>({ views: { json: json() } })
  .action(pairAgent);
