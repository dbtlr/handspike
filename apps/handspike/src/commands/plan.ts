import type { PlanAnswer } from '@handspike/api/requests.js';
import { approveJobsOption, previewSudoOption } from '@handspike/service/sudo.js';
import { Command } from '@loomcli/core';
import { json } from '@loomcli/plugins/format/views';
import { mcpCommand } from '@loomcli/plugins/mcp/extension';

import { planOnHub } from '../actions/plan.js';
import { hubSession } from '../hub/session.js';

export const planCommand = new Command('plan', {
  description:
    "Show the Hub's plan for this Node: each change its Fleet configuration makes, what the Hub cannot apply, the operations it would send, and the operations it holds back, with why. It changes nothing and needs no grant. The plan, without any operation's inputs, and its digest, which apply takes to push only this plan, are written to stdout as JSON.",
  extensions: [mcpCommand({ annotations: { openWorld: true, readOnly: true } })],
  uses: [hubSession],
})
  .option('sudo', previewSudoOption)
  .option('approve-jobs', approveJobsOption)
  .result<PlanAnswer>({ views: { json: json() } })
  .action(planOnHub);
