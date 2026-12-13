import {
  describeNotPushed,
  describeOperationChange,
  describePlan,
  describePlanRefusal,
  describeRunEnding,
} from '@handspike/api/describe.js';
import { followRun } from '@handspike/api/follow.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import type { PlanView, RunRecord } from '@handspike/api/requests.js';
import { passwordFrom, failForSudo, sudoOutcome, SudoInputError } from '@handspike/service/sudo.js';
import { EX_DATAERR, EX_TEMPFAIL, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import Package from '../../package.json' with { type: 'json' };
import { applyPlan } from '../apply/apply.js';
import type { ApplyRefusal, ApplyResult } from '../apply/apply.js';
import { planDigest } from '../apply/digest.js';
import { nothingLeftToDo, planNode, planView } from '../apply/plan.js';
import type { PlanRefusal } from '../apply/plan.js';
import { pushLockFolder } from '../apply/push-lock.js';
import type { nodeApplyCommand } from '../commands/node-apply.js';
import { behindStore } from '../database/behind.js';
import type { BehindRecord } from '../database/behind.js';
import { openExistingDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { runPusher } from '../runs/push.js';
import { PlanRefusedError } from './node-plan.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';
import { nextForNode } from './sudo.js';

// `handspike-hub node apply`: plans for a Node, asks, pushes the plan to its Agent, and follows the
// run through the database the service writes (ADR-0031).

/** What `node apply` writes to stdout. */
export type NodeApplyResult = {
  readonly reason?: 'needs-sudo' | 'sudo-password-refused' | undefined;
  readonly next?: string | undefined;
  readonly digest?: string;
  readonly node: NodeIdentity;
  readonly outcome:
    | 'refused'
    | 'plan-changed'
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

const now = (): string => new Date().toISOString();

export const applyForNode: ActionHandler<typeof nodeApplyCommand> = async (context) => {
  const { args, host, options, out, signal } = context;
  const node = args.node;
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const behindNow = () => behindStore(database).get(node) ?? null;
    const sudo = options['sudo-stdin'];
    const byName = context.provided.source === 'name';
    if (sudo && (byName || !options.yes)) {
      throw new SudoInputError('Use --sudo-stdin --yes only on the command line.');
    }
    const planned = await planNode({ checkout, database, now }, node, 'operator', sudo);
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
    const next = nextForNode(node, checkout, databasePath);
    const view = planView(plan, next);
    const digest = planDigest(plan);
    await out.info(describePlan(view).join('\n'));
    if (options.digest !== undefined && options.digest !== digest) {
      await out.results({ behind: behindNow(), digest, node, outcome: 'plan-changed', plan: view });
      throw new ApplyNotPushedError('The plan changed. Review the new plan before applying.');
    }
    const push = async () => {
      const password = sudo ? await passwordFrom(host, byName, options.yes) : undefined;
      const current = await planNode(
        { checkout, database, now },
        node,
        'operator',
        password !== undefined,
      );
      if (current.kind !== 'planned' || planDigest(current.plan) !== digest) {
        if (current.kind === 'planned') {
          await out.results({
            behind: behindNow(),
            digest: planDigest(current.plan),
            node,
            outcome: 'plan-changed',
            plan: planView(current.plan, next),
          });
        } else {
          await out.results({
            behind: behindNow(),
            node,
            outcome: 'refused',
            planRefusal: current.refusal,
          });
        }
        throw new ApplyNotPushedError('The plan changed. Review the new plan before applying.');
      }
      return applyPlan(apply, current.plan, password);
    };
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
      await out.results({
        behind: behindNow(),
        node,
        outcome: 'not-pushed',
        plan: view,
        refusal: result.refusal,
      });
      throw new ApplyNotPushedError(
        describeNotPushed(
          result.refusal,
          node,
          result.behind ? behindNow() : null,
          Package.version,
        ),
      );
    };

    if (nothingLeftToDo(plan) || plan.run.length === 0) {
      const result = await push();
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
        const sudoResult = sudoOutcome(view, undefined, next);
        await out.results({
          behind: behindNow(),
          digest,
          node,
          outcome: 'held',
          plan: view,
          ...sudoResult,
        });
        failForSudo(sudoResult);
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
    const result = await push();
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
      changed: async (operation) => out.info(describeOperationChange(operation, descriptions)),
      signal,
    });
    const sudoResult = sudoOutcome(view, followed.record, next);
    await out.results({
      behind: behindNow(),
      digest,
      node,
      ...sudoResult,
      outcome: followed.kind,
      plan: view,
      run: followed.record,
    });
    if (followed.kind === 'stopped') {
      await out.info(`Stopped following run ${result.run}; it goes on on ${node}.`);
      return;
    }
    failForSudo(sudoResult);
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
  const ending = describeRunEnding(record, node, held);
  await out.info(ending.lines.join('\n'));
  if (ending.failure?.kind === 'not-completed') {
    throw new RunNotCompletedError(ending.failure.message);
  }
  if (ending.failure?.kind === 'held') {
    throw new ApplyHeldError(ending.failure.message);
  }
}
