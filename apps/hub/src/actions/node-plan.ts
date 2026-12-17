import { describeBehind, describePlan, describePlanRefusal } from '@handspike/api/describe.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { PlanView } from '@handspike/api/requests.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import { planDigest } from '../apply/digest.js';
import { planNode, planView } from '../apply/plan.js';
import type { PlanRefusal } from '../apply/plan.js';
import type { nodePlanCommand } from '../commands/node-plan.js';
import { behindStore } from '../database/behind.js';
import type { BehindRecord } from '../database/behind.js';
import { openExistingDatabase } from '../database/open.js';
import { localIdentity } from '../network/ssh.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';
import { nextForNode } from './sudo.js';

// `handspike-hub node plan`: the Hub's plan for a Node, printed and given as a structured result.
// It pushes nothing and records nothing about the Node; opening the database, as every Hub command
// does, brings an older one to the current schema.

/** What `node plan` writes to stdout: the plan, or why the Hub made none. */
export type NodePlanResult =
  | {
      readonly node: NodeIdentity;
      readonly outcome: 'planned';
      readonly plan: PlanView;
      readonly digest: string;
      readonly behind: BehindRecord | null;
    }
  | {
      readonly node: NodeIdentity;
      readonly outcome: 'refused';
      readonly refusal: PlanRefusal;
      readonly behind: BehindRecord | null;
    };

/** The Hub made no plan for the Node. */
export class PlanRefusedError extends FatalError {
  static override readonly code = 'plan-refused';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'PlanRefusedError';
  }
}

export const planForNode: ActionHandler<typeof nodePlanCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const outcome = await planNode(
      { checkout, database, now: () => new Date().toISOString() },
      args.node,
      'operator',
      {
        approveJobs: options['approve-jobs'],
        identity: Boolean(await localIdentity(host.cwd, options['identity-file'])),
        sudo: options.sudo,
      },
    );
    const behind = behindStore(database).get(args.node) ?? null;
    const behindLine = behind === null ? [] : [describeBehind(behind)];
    if (outcome.kind === 'refused') {
      await out.results({ behind, node: args.node, outcome: 'refused', refusal: outcome.refusal });
      if (behindLine.length > 0) {
        await out.info(behindLine.join('\n'));
      }
      throw new PlanRefusedError(describePlanRefusal(outcome.refusal, args.node));
    }
    const view = planView(outcome.plan, nextForNode(args.node, databasePath));
    await out.results({
      behind,
      digest: planDigest(outcome.plan),
      node: args.node,
      outcome: 'planned',
      plan: view,
    });
    await out.info([...describePlan(view), ...behindLine].join('\n'));
  } finally {
    database.close();
  }
};
