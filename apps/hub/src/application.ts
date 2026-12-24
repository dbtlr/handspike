import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { service } from '@loomcli/plugins/service';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { fleetCommand } from './commands/fleet.js';
import { nodeCommand } from './commands/node.js';
import { procedureCommand } from './commands/procedure.js';
import { serveCommand } from './commands/serve.js';
import { storeCommand } from './commands/store.js';
import { hubService } from './service.js';

export const hub = new Application('handspike-hub', {
  description: 'Run the handspike Hub, which holds the Fleet configuration and drives every Agent.',
  plugins: [help(), suggestions(), version(), service(hubService)],
  version: Package.version,
})
  .command(serveCommand)
  .command(fleetCommand)
  .command(nodeCommand)
  .command(procedureCommand)
  .command(storeCommand);
