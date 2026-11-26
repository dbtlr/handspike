import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { serveCommand } from './commands/serve.js';

export const agent = new Application('handspike-agent', {
  description: 'Run the handspike Agent, which acts on this Node for the Hub.',
  plugins: [help(), suggestions(), version()],
  version: Package.version,
}).command(serveCommand);
