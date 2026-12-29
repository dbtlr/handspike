import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { approvalsCommand, approveCommand, withdrawCommand } from './commands/approvals.js';
import { privilegedCommand } from './commands/privileged.js';
import { serveCommand } from './commands/serve.js';

export const agent = new Application('handspike-agent', {
  description: 'Keep a connection to a paired Hub.',
  plugins: [help(), version()],
  version: Package.version,
})
  .command(serveCommand)
  .command(approveCommand)
  .command(withdrawCommand)
  .command(approvalsCommand)
  .command(privilegedCommand);
