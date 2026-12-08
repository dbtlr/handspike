import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_DATAERR, EX_TEMPFAIL, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import Package from '../../package.json' with { type: 'json' };
import { applyPlan, describeApplyRefusal } from '../apply/apply.js';
import type { ApplyRefusal, ApplyResult } from '../apply/apply.js';
import { followRun } from '../apply/follow.js';
import { describePlanRefusal, nothingLeftToDo, planNode } from '../apply/plan.js';
import type { PlanRefusal } from '../apply/plan.js';
import { pushLockFolder } from '../apply/push-lock.js';
import type { nodeApplyCommand } from '../commands/node-apply.js';
import { behindStore } from '../database/behind.js';
import type { BehindRecord } from '../database/behind.js';
import { openExistingDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import type { RecordedOperation, RunRecord } from '../database/runs.js';
import { runPusher } from '../runs/push.js';
import { describeBehind, describePlan, planView, PlanRefusedError } from './node-plan.js';
import type { PlanView } from './node-plan.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';

// `handspike-hub node apply`: plans for a Node, asks, pushes the plan to its Agent, and follows the
// run through the database the service writes (ADR-0031).

/** What `node apply` writes to stdout. */
export type NodeApplyResult = {
  readonly node: NodeIdentity;
  readonly outcome:
    | 'refused'
    | 'declined'
    | 'nothing-to-do'
    | 'held'
    | 'not-pushed'
    | 'ended'
    | 'stopped';
  readonly plan?: PlanView;
  readonly planRefusal?: PlanRefusal;
  readonly refusal?: ApplyRefusal;
  /** The run's record, without any operation's inputs. */
  readonly run?: RunRecord;
  readonly behind: BehindRecord | null;
};

/**
 * The plan's held operations were not sent, so the Node is behind: either every operation was held
 * and nothing was pushed, or the run that was pushed completed without them. It exits as
 * `ApplyNotPushedError` does, since the Node is behind in both cases, under its own code.
 */
export class ApplyHeldError extends FatalError {
  static override readonly code = 'apply-held';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'ApplyHeldError';
  }
}

/** The Hub pushed nothing: the Agent could not be reached, or a run already holds the Node. */
export class ApplyNotPushedError extends FatalError {
  static override readonly code = 'apply-not-pushed';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'ApplyNotPushedError';
  }
}

/** The run ended with an operation that failed or was skipped, or was lost. */
export class RunNotCompletedError extends FatalError {
  static override readonly code = 'run-not-completed';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'RunNotCompletedError';
  }
}

const marks = { completed: '✓ completed', failed: '✗ failed', skipped: '– skipped' } as const;

function describeChange(operation: RecordedOperation, descriptions: ReadonlyMap<string, string>) {
  const what = descriptions.get(operation.id) ?? operation.id;
  switch (operation.status) {
    case 'working': {
      return `→ working ${what}`;
    }
    case 'completed':
    case 'failed':
    case 'skipped': {
      const detail = operation.detail === undefined ? '' : `: ${operation.detail}`;
      return `${marks[operation.status]} ${what}${detail}`;
    }
    default: {
      return `${operation.status} ${what}`;
    }
  }
}

const now = (): string => new Date().toISOString();

export const applyForNode: ActionHandler<typeof nodeApplyCommand> = async (context) => {
  const { args, host, options, out, signal } = context;
  const node = args.node;
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const behindNow = () => behindStore(database).get(node) ?? null;
    const planned = await planNode({ checkout, database, now }, node, 'operator');
    if (planned.kind === 'refused') {
      await out.results({
        behind: behindNow(),
        node,
        outcome: 'refused',
        planRefusal: planned.refusal,
      });
      throw new PlanRefusedError(describePlanRefusal(planned.refusal, node));
    }
    const { plan } = planned;
    const view = planView(plan);
    await out.info(describePlan(plan).join('\n'));
    const apply = {
      checkout,
      database,
      now,
      pushLocks: pushLockFolder(databasePath),
      pusher: runPusher({ database, now, version: Package.version }),
    };

    // Reports an apply that pushed nothing, and fails.
    const notPushed = async (
      result: Extract<ApplyResult, { kind: 'not-pushed' }>,
    ): Promise<never> => {
      const message = describeApplyRefusal(result.refusal, node, Package.version);
      await out.results({
        behind: behindNow(),
        node,
        outcome: 'not-pushed',
        plan: view,
        refusal: result.refusal,
      });
      const record = behindNow();
      if (result.behind && record !== null && !message.includes(' is behind')) {
        throw new ApplyNotPushedError(`${message}\n${describeBehind(record)}`);
      }
      throw new ApplyNotPushedError(message);
    };

    if (nothingLeftToDo(plan) || plan.run.length === 0) {
      const result = await applyPlan(apply, plan);
      if (result.kind === 'nothing-to-do') {
        await out.info(
          result.behind === 'cleared'
            ? `${node} matches its configuration; nothing pushed.`
            : `${node} matches its configuration; nothing pushed. It stays behind: a run or a newer record holds it.`,
        );
        await out.results({ behind: behindNow(), node, outcome: 'nothing-to-do', plan: view });
        return;
      }
      if (result.kind === 'all-held') {
        await out.info(
          `Nothing was pushed: every operation is held back. ${node} is behind until they can be sent.`,
        );
        await out.results({ behind: behindNow(), node, outcome: 'held', plan: view });
        // Nothing was pushed and the Node is behind: exit as for a push the Agent did not accept.
        throw new ApplyHeldError(`Every operation for ${node} is held back; none was sent.`);
      }
      if (result.kind !== 'not-pushed') {
        throw new Error(`Unexpected apply result ${result.kind}.`);
      }
      await notPushed(result);
      return;
    }

    const go = await confirm(context, {
      default: false,
      message: `Push ${String(plan.run.length)} operation(s) to ${node}?`,
      option: 'yes',
    });
    if (!go) {
      await out.info('Nothing was pushed.');
      await out.results({ behind: behindNow(), node, outcome: 'declined', plan: view });
      return;
    }

    // The abort signal is never given to the push: an abort stops only the follower.
    const result = await applyPlan(apply, plan);
    if (result.kind === 'not-pushed') {
      await notPushed(result);
    }
    if (result.kind !== 'pushed') {
      throw new Error(`Unexpected apply result ${result.kind}.`);
    }

    const descriptions = new Map(
      plan.run.map(({ description, operation }) => [operation.id, description]),
    );
    await out.info(`Pushed run ${result.run} to ${node}.`);
    const followed = await followRun(runStore(database), result.run, {
      changed: async (operation) => out.info(describeChange(operation, descriptions)),
      signal,
    });
    await out.results({
      behind: behindNow(),
      node,
      outcome: followed.kind,
      plan: view,
      run: followed.record,
    });
    if (followed.kind === 'stopped') {
      await out.info(`Stopped following run ${result.run}; it goes on on ${node}.`);
      return;
    }
    await finish(out, node, followed.record, result.held.length);
  } finally {
    database.close();
  }
};

// Prints how the run ended, and fails when it did not complete.
async function finish(
  out: { info: (message: string) => Promise<void> },
  node: NodeIdentity,
  record: RunRecord,
  held: number,
): Promise<void> {
  const count = (status: RecordedOperation['status']) =>
    record.operations.filter((operation) => operation.status === status).length;
  const [completed, failed, skipped] = [count('completed'), count('failed'), count('skipped')];
  await out.info(
    `Run ${record.run} ended: ${String(completed)} completed, ${String(failed)} failed, ${String(skipped)} skipped.`,
  );
  if (held > 0) {
    await out.info(`${String(held)} operation(s) were held back and not sent.`);
  }
  if (record.outcome === 'lost') {
    // The operations the loss decided carry its reason, and took their status when the run ended.
    const lost = record.operations.find(
      (operation) => operation.statusAt === record.endedAt && operation.detail !== undefined,
    );
    throw new RunNotCompletedError(
      `Run ${record.run} was lost; ${node} is behind.${lost?.detail === undefined ? '' : ` ${lost.detail}`}`,
    );
  }
  if (failed > 0 || skipped > 0) {
    await out.info(
      `${node} is behind. A Hub serving with its Fleet configuration checkout pushes these again at a later report; without one, apply again.`,
    );
    throw new RunNotCompletedError(
      `${String(failed)} operation(s) failed and ${String(skipped)} were skipped on ${node}.`,
    );
  }
  if (held > 0) {
    // Every pushed operation completed, but the Node is still behind by what was held.
    throw new ApplyHeldError(
      `${node} is behind: ${String(held)} operation(s) were held back and not sent.`,
    );
  }
}
