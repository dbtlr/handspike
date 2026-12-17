import { planDigestSchema } from '@handspike/api/requests.js';
import { approveJobsOption, sudoOption } from '@handspike/service/sudo.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';

import { applyOnHub } from '../actions/apply.js';
import type { ApplyResult } from '../actions/apply.js';
import { hubSession } from '../hub/session.js';

export const applyCommand = new Command('apply', {
  description:
    "Apply the Hub's plan to this Node: show the plan, ask, have the Hub push it to this Node's Agent, and follow the run until it ends. It needs the apply grant. The Hub pushes only the plan that was shown, or the one --digest names, and answers a plan that changed meanwhile without pushing anything. Network changes and recovery require a reviewed --digest even with --yes or MCP confirmation. Stopping the command stops only the following: the run goes on. As an MCP tool, without yes it answers the plan and its digest and pushes nothing, and with yes it answers as soon as the run is pushed, naming it, to follow with state.",
  extensions: [
    mcpCommand({ annotations: { destructive: true, idempotent: false, openWorld: true } }),
  ],
  uses: [hubSession],
})
  .option('sudo-stdin', sudoOption)
  .option('yes', { description: 'Push without asking.', short: 'y', type: 'boolean' })
  .option('digest', {
    description: 'Push only the plan with this digest, which plan gave.',
    type: 'string',
    validate: planDigestSchema,
  })
  .option('approve-jobs', approveJobsOption)
  .requires('approve-jobs', 'digest')
  .result<ApplyResult>({ views: { json: json() } })
  .action(applyOnHub);
