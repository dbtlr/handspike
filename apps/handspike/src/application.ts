import { Application } from '@loomcli/core';
import type { EnvironmentOf } from '@loomcli/core';
import { completion } from '@loomcli/plugins/completion';
import { format } from '@loomcli/plugins/format';
import { help } from '@loomcli/plugins/help';
import { mcp } from '@loomcli/plugins/mcp';
import { mcpInput } from '@loomcli/plugins/mcp/extension';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { agentCommand } from './commands/agent.js';
import { applyCommand } from './commands/apply.js';
import { appsCommand } from './commands/apps.js';
import { captureCommand } from './commands/capture.js';
import { composeCommand } from './commands/compose.js';
import { hostCommand } from './commands/host.js';
import { planCommand } from './commands/plan.js';
import { stateCommand } from './commands/state.js';
import { workspaceCommand } from './commands/workspace.js';
import { hubRequestFailures } from './hub/session.js';

const configured = new Application('handspike', {
  description: 'Manage the configuration of every host in the fleet.',
  // The MCP server serves plan, apply, and state, the Commands that carry an `mcpCommand` value.
  plugins: [help(), suggestions(), version(), format({ short: 'o' }), completion(), mcp()],
  translators: [hubRequestFailures],
  version: Package.version,
}).globalOption('repo', {
  description:
    'Path to the handspike repository. Defaults to the nearest one above the working directory.',
  env: 'HANDSPIKE_REPO',
  // The requests to the Hub, the only tools, read no repository.
  extensions: [mcpInput({ exclude: true })],
  type: 'string',
});

declare module '@loomcli/core' {
  // An interface, so that it merges with Loom's own `Register`; a type alias would not.
  // oxlint-disable-next-line typescript/consistent-type-definitions
  interface Register {
    environment: EnvironmentOf<typeof configured>;
  }
}

export const handspike = configured
  .command(hostCommand)
  .command(captureCommand)
  .command(planCommand)
  .command(applyCommand)
  .command(stateCommand)
  .command(composeCommand)
  .command(appsCommand)
  .command(workspaceCommand)
  .command(agentCommand);
