import {
  describeAllHeld,
  describeNotPushed,
  describeOperationChange,
  describePlan,
  describePlanRefusal,
  describeRunEnding,
} from '@handspike/api/describe.js';
import { followRun } from '@handspike/api/follow.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { needsNetworkApproval, splitHolds } from '@handspike/api/requests.js';
import type {
  ApplyAnswer,
  ApplyRefusal,
  BehindRecord,
  PlanRefusal,
  PlanView,
  RunRecord,
} from '@handspike/api/requests.js';
import {
  passwordFrom,
  failForSudo,
  sudoCommand,
  sudoOutcome,
  SudoInputError,
} from '@handspike/service/sudo.js';
import { EX_DATAERR, EX_TEMPFAIL, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import Package from '../../package.json' with { type: 'json' };
import type { nodeApplyCommand } from '../commands/node-apply.js';
import { behindStore } from '../database/behind.js';
import { openExistingDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { localHub } from '../local/client.js';
import { localIdentity } from '../network/ssh.js';
import { PlanRefusedError } from './node-plan.js';
import { databasePathFrom } from './serve.js';
import { nextForNode } from './sudo.js';

// `handspike-hub node apply`: has the Hub serving its database plan for a Node, shows the plan and
// asks, has the serving Hub push the plan it showed to the Node's Agent, and follows the run through
// the database the service writes. The serving Hub plans and applies
// as for the CLI's requests of that Node, without the grant check.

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

/**
 * Asks the serving Hub for the plan, shows it, and, unless the plan sends nothing, asks before it
 * has the serving Hub push it, sending the digest it showed, or the one `--digest` names; a plan
 * whose digest is not the one `--digest` names fails before it asks. A sudo password read from a
 * pipe with `--sudo-stdin --yes` goes to the serving Hub in the apply's body, and stays in memory.
 * A plan that changed before the apply pushes nothing and fails. Once pushed, it follows the run
 * until its record ends; the run's signal stops only the following.
 */
export const applyForNode: ActionHandler<typeof nodeApplyCommand> = async (context) => {
  const { args, host, options, out, signal } = context;
  const node = args.node;
  const databasePath = databasePathFrom(host, options.database);
  const approveJobs = options['approve-jobs'];
  const sudo = options['sudo-stdin'];
  const byName = context.provided.source === 'name';
  if (sudo && (byName || !options.yes)) {
    throw new SudoInputError('Use --sudo-stdin --yes only on the command line.');
  }
  const database = openExistingDatabase(databasePath);
  try {
    const hub = localHub(databasePath, Package.version);
    const behindNow = () => behindStore(database).get(node) ?? null;
    const next = nextForNode(node, databasePath);
    // The plan as the serving Hub gives it, naming this command for a plan that needs sudo.
    const shown = (plan: PlanView): PlanView =>
      plan.next === undefined ? plan : { ...plan, next: sudoCommand(plan, next) };

    const identity = await localIdentity(host.cwd, options['identity-file']);
    const planned = await hub.plan(node, {
      approveJobs,
      identity: identity !== undefined,
      sudo,
    });
    if (planned.outcome === 'refused') {
      await out.results({
        behind: behindNow(),
        node,
        outcome: 'refused',
        planRefusal: planned.refusal,
      });
      throw new PlanRefusedError(describePlanRefusal(planned.refusal, node));
    }
    const { digest } = planned;
    const view = shown(planned.plan);
    await out.info(describePlan(view).join('\n'));
    if (options.digest !== undefined && options.digest !== digest) {
      await out.results({ behind: behindNow(), digest, node, outcome: 'plan-changed', plan: view });
      throw new ApplyNotPushedError('The plan changed. Review the new plan before applying.');
    }

    if (needsNetworkApproval(view) && options.digest === undefined) {
      await out.results({ behind: behindNow(), digest, node, outcome: 'held', plan: view });
      throw new ApplyHeldError('Review the network plan and supply --digest before applying.');
    }
    if (view.recovery && !view.recovery.proof) {
      await out.results({ behind: behindNow(), digest, node, outcome: 'held', plan: view });
      throw new ApplyHeldError(view.recovery.detail);
    }
    if (view.run.length > 0 || view.recovery) {
      const go = await confirm(context, {
        default: false,
        message: view.recovery
          ? `Release the network hold and apply this plan to ${node}?`
          : `Push ${String(view.run.length)} operation(s) to ${node}?`,
        option: 'yes',
      });
      if (!go) {
        await out.info('Nothing was pushed.');
        await out.results({ behind: behindNow(), node, outcome: 'declined', plan: view });
        return;
      }
    }

    // The abort signal is never given to the apply: an abort stops only the follower.
    const password = sudo ? await passwordFrom(host, byName, options.yes) : undefined;
    const answer = await hub.apply(node, {
      approveJobs,
      approveNetwork: needsNetworkApproval(view) ? true : undefined,
      digest,
      identity,
      sudoPassword: password,
    });
    if (
      (answer.outcome === 'nothing-to-do' ||
        answer.outcome === 'pushed' ||
        answer.outcome === 'held') &&
      answer.plan.recovery?.proof
    ) {
      await out.info(`Network hold released on ${node}.`);
    }
    switch (answer.outcome) {
      case 'refused': {
        await out.results({
          behind: behindNow(),
          node,
          outcome: 'refused',
          planRefusal: answer.refusal,
        });
        throw new ApplyNotPushedError('The plan changed. Review the new plan before applying.');
      }
      case 'plan-changed': {
        await out.results({
          behind: behindNow(),
          digest: answer.digest,
          node,
          outcome: 'plan-changed',
          plan: shown(answer.plan),
        });
        throw new ApplyNotPushedError('The plan changed. Review the new plan before applying.');
      }
      case 'nothing-to-do': {
        await out.info(
          answer.behind === null
            ? `${node} matches its configuration; nothing pushed.`
            : `${node} matches its configuration; nothing pushed. It stays behind: a run or a newer record holds it.`,
        );
        await out.results({ behind: behindNow(), node, outcome: 'nothing-to-do', plan: view });
        return;
      }
      case 'held': {
        await out.info(describeAllHeld(answer.held, node, answer.behind));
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
        if (splitHolds(answer.held).owed.length === 0) {
          return;
        }
        // Nothing was pushed and the Node is behind: exit as for a push the Agent did not accept.
        throw new ApplyHeldError(`Every operation for ${node} is held back; none was sent.`);
      }
      case 'not-pushed': {
        await out.results({
          behind: behindNow(),
          node,
          outcome: 'not-pushed',
          plan: view,
          refusal: answer.refusal,
        });
        throw new ApplyNotPushedError(
          describeNotPushed(answer.refusal, node, answer.behind, Package.version),
        );
      }
      case 'pushed': {
        break;
      }
      default: {
        throw new Error(
          `Unexpected apply answer ${(answer satisfies never as ApplyAnswer).outcome}.`,
        );
      }
    }

    const descriptions = new Map(
      view.run.map(({ description, operation }) => [operation.id, description]),
    );
    await out.info(`Pushed run ${answer.run} to ${node}.`);
    const followed = await followRun(runStore(database), answer.run, {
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
      await out.info(`Stopped following run ${answer.run}; it goes on on ${node}.`);
      return;
    }
    failForSudo(sudoResult);
    await finish(out, node, followed.record, answer);
  } finally {
    database.close();
  }
};

// Prints how the run ended, and fails when it did not complete.
async function finish(
  out: { info: (message: string) => Promise<void> },
  node: NodeIdentity,
  record: RunRecord,
  { behind, held }: Pick<Extract<ApplyAnswer, { outcome: 'pushed' }>, 'behind' | 'held'>,
): Promise<void> {
  const { owed, staged } = splitHolds(held);
  const ending = describeRunEnding(record, node, behind, owed.length, staged.length);
  await out.info(ending.lines.join('\n'));
  if (ending.failure?.kind === 'not-completed') {
    throw new RunNotCompletedError(ending.failure.message);
  }
  if (ending.failure?.kind === 'held') {
    throw new ApplyHeldError(ending.failure.message);
  }
}
