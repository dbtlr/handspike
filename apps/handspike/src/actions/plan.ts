import { describeBehind, describePlan, describePlanRefusal } from '@handspike/api/describe.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import type { planCommand } from '../commands/plan.js';

// `handspike plan`: asks the Hub for this Node's plan (ADR-0046) and prints it as the Hub's own
// `node plan` does.

/** The Hub made no plan for the Node. */
export class PlanRefusedError extends FatalError {
  static override readonly code = 'plan-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'PlanRefusedError';
  }
}

export const planOnHub: ActionHandler<typeof planCommand> = async ({ options, out, provided }) => {
  const answer = await provided.hub.client.plan({
    approveJobs: options['approve-jobs'],
    sudo: options.sudo,
  });
  await out.results(answer);
  const behind = answer.behind === null ? [] : [describeBehind(answer.behind)];
  if (answer.outcome === 'refused') {
    if (behind.length > 0) {
      await out.info(behind.join('\n'));
    }
    throw new PlanRefusedError(describePlanRefusal(answer.refusal, answer.node));
  }
  await out.info([...describePlan(answer.plan), ...behind].join('\n'));
};
