import { Application } from '@loomcli/core';
import { help } from '@loomcli/plugins/help';
import { mcp } from '@loomcli/plugins/mcp';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { accessCommand } from './commands/access.js';
import { planCommand, applyCommand, historyCommand } from './commands/changes.js';
import { inventoryCommand } from './commands/inventory.js';
import { sshCommand, sshStatus } from './commands/ssh.js';
import { statusCommand } from './commands/status.js';
import { cancelCommand, findingsCommand, runCommand } from './commands/tasks.js';

export const handspike = new Application('handspike', {
  description: 'Inspect Nodes and review recipe changes on the Hub machine.',
  plugins: [help(), version(), mcp({ authorize: () => false }), sshStatus()],
  // After Ctrl-C an access apply still tests, and if needed undoes, the change it is making. A
  // second Ctrl-C ends it at once.
  shutdown: { timeout: 300_000 },
  version: Package.version,
})
  .command(statusCommand)
  .command(inventoryCommand)
  .command(planCommand)
  .command(applyCommand)
  .command(runCommand)
  .command(cancelCommand)
  .command(findingsCommand)
  .command(historyCommand)
  .command(accessCommand)
  .command(sshCommand);
