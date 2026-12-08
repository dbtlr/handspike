import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_DATAERR, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import { describeHoldReason, describePlanRefusal, planNode } from '../apply/plan.js';
import type { NodePlan, PlanRefusal, PlannedOperation } from '../apply/plan.js';
import type { nodePlanCommand } from '../commands/node-plan.js';
import { behindStore } from '../database/behind.js';
import type { BehindRecord } from '../database/behind.js';
import { openExistingDatabase } from '../database/open.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';

// `handspike-hub node plan`: the Hub's plan for a Node, printed and given as a structured result.
// It pushes nothing and records nothing about the Node; opening the database, as every Hub command
// does, brings an older one to the current schema.

/** A plan as `node plan` gives it: its operations carry no inputs, which can hold secret values. */
export type PlanView = Omit<NodePlan, 'run'> & {
  readonly run: readonly {
    readonly operation: Omit<PlannedOperation['operation'], 'inputs'>;
    readonly description: string;
  }[];
};

/** What `node plan` writes to stdout: the plan, or why the Hub made none. */
export type NodePlanResult =
  | {
      readonly node: NodeIdentity;
      readonly outcome: 'planned';
      readonly plan: PlanView;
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

/** The sentence that says the Node is behind, why, and since when. */
export const describeBehind = (record: BehindRecord): string =>
  `${record.node} is behind (${record.reason}) since ${record.since}: ${record.detail}`;

/** The plan without the inputs of its operations. */
export function planView(plan: NodePlan): PlanView {
  return {
    ...plan,
    run: plan.run.map(({ description, operation: { inputs: _inputs, ...operation } }) => ({
      description,
      operation,
    })),
  };
}

const row = (each: NodePlan['changes'][number]): string =>
  `  ${each.action} ${each.provider} ${each.item}: ${each.detail}`;

/**
 * The plan as lines for a person: the changes that have an operation, the items it reports and
 * does not apply, such as an unmanaged item, the operations to send, and what is held. Both
 * `node plan` and `node apply` print it, so it says what the plan holds, not what will happen.
 */
export function describePlan(plan: NodePlan): string[] {
  // Each row the plan cannot apply is also one of its changes: take each out once, so a change
  // with an operation that reads the same as one without stays among those to apply.
  const notApplied = plan.cannotApply.map(row);
  const applied = plan.changes.map(row).filter((line) => {
    const found = notApplied.indexOf(line);
    if (found === -1) {
      return true;
    }
    notApplied.splice(found, 1);
    return false;
  });
  const lines =
    applied.length === 0
      ? [`${plan.node} matches its configuration; there is nothing to do.`]
      : [`${plan.node}: ${String(applied.length)} change(s) to apply.`, ...applied];
  if (plan.cannotApply.length > 0) {
    lines.push(
      `Reported, not applied (${String(plan.cannotApply.length)}):`,
      ...plan.cannotApply.map(row),
    );
  }
  if (plan.run.length > 0) {
    lines.push(
      `Operations to send (${String(plan.run.length)}):`,
      ...plan.run.map(
        ({ description, operation }) =>
          `  ${description}${operation.attended ? ' (attended)' : ''}`,
      ),
    );
  }
  if (plan.held.length > 0) {
    lines.push(
      `Held, not sent (${String(plan.held.length)}):`,
      ...plan.held.map(
        ({ description, reason }) => `  ${description}: ${describeHoldReason(reason)}`,
      ),
    );
  }
  return lines;
}

export const planForNode: ActionHandler<typeof nodePlanCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const outcome = await planNode(
      { checkout, database, now: () => new Date().toISOString() },
      args.node,
      'operator',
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
    await out.results({
      behind,
      node: args.node,
      outcome: 'planned',
      plan: planView(outcome.plan),
    });
    await out.info([...describePlan(outcome.plan), ...behindLine].join('\n'));
  } finally {
    database.close();
  }
};
