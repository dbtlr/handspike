import { Command } from '@loomcli/core';

import { defaultListen, serveHub } from '../actions/serve.js';

export const serveCommand = new Command('serve', {
  description: 'Run the Hub service: its HTTP API over its database.',
})
  .option('listen', {
    default: defaultListen,
    description: 'The address to listen on, as host:port.',
    env: 'HANDSPIKE_HUB_LISTEN',
    type: 'string',
  })
  .option('database', {
    description:
      'The database file. Defaults to handspike-hub/hub.db under $XDG_STATE_HOME, or under $HOME/.local/state.',
    env: 'HANDSPIKE_HUB_DATABASE',
    type: 'string',
  })
  .action(serveHub);
