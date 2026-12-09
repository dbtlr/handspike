import { Command } from '@loomcli/core';

import { defaultListen, serveHub } from '../actions/serve.js';
import { buildsOption } from './builds-option.js';
import { databaseOption } from './database-option.js';
import { fleetOption } from './fleet-option.js';
import { updateBoundOptions } from './update-options.js';

export const serveCommand = new Command('serve', {
  description: 'Run the Hub service: its HTTP API over its database.',
})
  .option('listen', {
    default: defaultListen,
    description: 'The address to listen on, as host:port.',
    env: 'HANDSPIKE_HUB_LISTEN',
    type: 'string',
  })
  .options(fleetOption)
  .options(databaseOption)
  .options(buildsOption)
  .options(updateBoundOptions)
  .action(serveHub);
