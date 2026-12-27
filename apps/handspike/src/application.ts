import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { statusCommand } from './commands/status.js';

export const handspike = new Application('handspike', {
  description: 'Read Node status on the Hub machine.',
  plugins: [help(), version()],
  version: Package.version,
}).command(statusCommand);
