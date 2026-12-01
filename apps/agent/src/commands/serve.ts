import { Command } from '@loomcli/core';

import { serveAgent } from '../actions/serve.js';
import { defaultListen } from '../serve-rules.js';

export const serveCommand = new Command('serve', {
  description: 'Run the Agent service on this Node: its HTTP API and its local state-shift log.',
})
  .option('listen', {
    default: defaultListen,
    description: 'The address to listen on, as host:port.',
    env: 'HANDSPIKE_AGENT_LISTEN',
    type: 'string',
  })
  .option('state', {
    description:
      'The folder for the Agent state. Defaults to handspike-agent/state under $XDG_STATE_HOME, or under $HOME/.local/state.',
    env: 'HANDSPIKE_AGENT_STATE',
    type: 'string',
  })
  .action(serveAgent);
