import { Command } from '@loomcli/core';

import { composeHost } from '../actions/compose.js';

export const composeCommand = new Command('compose', {
  description:
    'Print the desired state a host composes from its layers, with where each file comes from.',
})
  .option('host', { type: 'string', description: 'The host to compose. Defaults to this machine.' })
  .action(composeHost);
