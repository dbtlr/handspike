import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { bundleCommand } from './commands/bundle.js';
import { pairCommand } from './commands/pair.js';
import { serveCommand } from './commands/serve.js';

export const hub = new Application('handspike-hub', {
  description: 'Pair Nodes and record authenticated contact.',
  plugins: [help(), version()],
  version: Package.version,
})
  .command(serveCommand)
  .command(pairCommand)
  .command(bundleCommand);
