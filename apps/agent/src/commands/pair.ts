import { Command } from '@loomcli/core';

import { pairAgent } from '../actions/pair.js';

export const pairCommand = new Command('pair', {
  description:
    'Take the pairing bundle the Hub wrote, as JSON on stdin, while the Agent is stopped. The Hub runs it while pairing the Node.',
  hidden: true,
})
  .stdin({ description: 'The pairing bundle, as JSON.', required: true })
  .option('state', {
    description: 'The Agent state folder. Defaults to the one the installed service names.',
    type: 'string',
  })
  .action(pairAgent);
