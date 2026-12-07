import { Command } from '@loomcli/core';

import { defaultListen, serveHub } from '../actions/serve.js';
import { databaseOption } from './database-option.js';

export const serveCommand = new Command('serve', {
  description: 'Run the Hub service: its HTTP API over its database.',
})
  .option('listen', {
    default: defaultListen,
    description: 'The address to listen on, as host:port.',
    env: 'HANDSPIKE_HUB_LISTEN',
    type: 'string',
  })
  .option('fleet', {
    description:
      'The checkout of the Fleet configuration, a folder holding fleet/hosts. The Hub names each Node its capture scope from it. Without it, the Hub names none.',
    env: 'HANDSPIKE_HUB_FLEET',
    type: 'string',
  })
  .options(databaseOption)
  .action(serveHub);
