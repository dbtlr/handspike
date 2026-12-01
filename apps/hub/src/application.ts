import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { service } from '@loomcli/plugins/service';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { serveCommand } from './commands/serve.js';
import { probeHealth, serviceEnvironment, serviceLabel } from './service.js';

export const hub = new Application('handspike-hub', {
  description: 'Run the handspike Hub, which holds the Fleet configuration and drives every Agent.',
  plugins: [
    help(),
    suggestions(),
    version(),
    service({
      environment: serviceEnvironment,
      label: serviceLabel,
      probe: probeHealth,
      run: ['serve'],
    }),
  ],
  version: Package.version,
}).command(serveCommand);
