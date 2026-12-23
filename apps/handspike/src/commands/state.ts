import { runIdentitySchema } from '@handspike/api/identity.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';

import { stateOnHub } from '../actions/state.js';
import type { StateResult } from '../actions/state.js';
import { hubSession } from '../hub/session.js';

export const stateCommand = new Command('state', {
  description:
    "Show what the Hub holds about this Node: when it last reported, each capture source's latest capture, whether it is behind and why, the jobs that no schedule starts, its latest runs, and its latest drift with the things that lost coverage because their formula was retired. With --run, show that run instead, with each operation's status. It changes nothing and needs no grant. The answer is written to stdout as JSON.",
  extensions: [mcpCommand({ annotations: { openWorld: true, readOnly: true } })],
  uses: [hubSession],
})
  .option('run', {
    description: "A run's identity, as apply names it: show that run of this Node.",
    type: 'string',
    validate: runIdentitySchema,
  })
  .result<StateResult>({ views: { json: json() } })
  .action(stateOnHub);
