import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { service } from '@loomcli/plugins/service';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { executorCommand } from './commands/executor.js';
import { expectAttemptCommand } from './commands/expect-attempt.js';
import { pairCommand } from './commands/pair.js';
import { serveCommand } from './commands/serve.js';
import { launchDaemon } from './launch-daemon/plugin.js';
import { agentService } from './service.js';

export const agent = new Application('handspike-agent', {
  description: 'Run the handspike Agent, which acts on this Node for the Hub.',
  plugins: [help(), suggestions(), version(), service(agentService), launchDaemon()],
  version: Package.version,
})
  .command(serveCommand)
  .command(expectAttemptCommand)
  .command(pairCommand)
  .command(executorCommand);
