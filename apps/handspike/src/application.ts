import { Application } from '@loomcli/core';
import type { EnvironmentOf } from '@loomcli/core';
import { completion } from '@loomcli/plugins/completion';
import { format } from '@loomcli/plugins/format';
import { help } from '@loomcli/plugins/help';
import { mcp } from '@loomcli/plugins/mcp';
import { skills } from '@loomcli/plugins/skills';
import { suggestions } from '@loomcli/plugins/suggestions';
import { version } from '@loomcli/plugins/version';

import Package from '../package.json' with { type: 'json' };
import { applyCommand } from './commands/apply.js';
import { planCommand } from './commands/plan.js';
import { stateCommand } from './commands/state.js';
import { hubRequestFailures } from './hub/session.js';

const configured = new Application('handspike', {
  description: "Plan, apply, and show this Node's configuration through the Hub.",
  // The MCP server serves plan, apply, and state, the Commands that carry an `mcpCommand` value.
  plugins: [
    help(),
    suggestions(),
    version(),
    format({ short: 'o' }),
    completion(),
    mcp(),
    // An Orchestrator installs this into a Fleet checkout to learn to write its recipes.
    skills({
      folder: new URL('../skills/', import.meta.url),
      skills: [{ name: 'handspike-recipes', commands: [['plan'], ['apply'], ['state']] }],
    }),
  ],
  translators: [hubRequestFailures],
  version: Package.version,
});

declare module '@loomcli/core' {
  // An interface, so that it merges with Loom's own `Register`; a type alias would not.
  // oxlint-disable-next-line typescript/consistent-type-definitions
  interface Register {
    environment: EnvironmentOf<typeof configured>;
  }
}

export const handspike = configured
  .command(planCommand)
  .command(applyCommand)
  .command(stateCommand);
