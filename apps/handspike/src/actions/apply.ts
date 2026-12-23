import { setTimeout as sleep } from 'node:timers/promises';

import {
  describeAllHeld,
  describeNotPushed,
  describeOperationChange,
  describePlan,
  describePlanRefusal,
  describeRunEnding,
} from '@handspike/api/describe.js';
import { followRun } from '@handspike/api/follow.js';
import type { FollowResult } from '@handspike/api/follow.js';
import { HubRequestError } from '@handspike/api/hub-client.js';
import type { HubClient } from '@handspike/api/hub-client.js';
import type {
  ApplyAnswer,
  ApplyRefusal,
  BehindRecord,
  PlanAnswer,
  PlanRefusal,
  PlanView,
  RunRecord,
} from '@handspike/api/requests.js';
import { needsNetworkApproval, splitHolds } from '@handspike/api/requests.js';
import { failForSudo, passwordFrom, sudoOutcome, SudoInputError } from '@handspike/service/sudo.js';
import { EX_DATAERR, EX_TEMPFAIL, EX_UNAVAILABLE, FatalError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';
import { confirm } from '@loomcli/prompts';

import type { applyCommand } from '../commands/apply.js';
import { requestFailure } from '../hub/session.js';
import { PlanRefusedError } from './plan.js';

// `handspike apply`: asks the Hub for this Node's plan, shows it, asks, and has the Hub push the
// plan it showed, then follows the run by reading it. It mirrors the Hub's own
// `node apply`, through the Hub's requests.

/** How often `apply` reads the run it follows, in milliseconds. */
const followPollMs = 1000;

/** How many times `apply` reads the run once, while the Hub cannot be reached or fails to answer. */
const runReadAttempts = 3;

/** What `apply` writes to stdout. */
export type ApplyResult = {
  readonly reason?: 'needs-sudo' | 'sudo-password-refused' | undefined;
  readonly next?: string | undefined;
  readonly node: string;
  readonly outcome:
    | 'refused'
    | 'planned'
    | 'declined'
    | 'plan-changed'
    | 'nothing-to-do'
    | 'held'
    | 'not-pushed'
    | 'pushed'
    | 'ended'
    | 'stopped';
  readonly behind: BehindRecord | null;
  /** The plan last shown, without any operation's inputs. */
  readonly plan?: PlanView;
  /** The digest of `plan`, which `--digest` takes. */
  readonly digest?: string;
  readonly planRefusal?: PlanRefusal;
  readonly refusal?: ApplyRefusal;
  /** The identity of the run the Hub pushed. */
  readonly run?: string;
  /** The run's record when the command followed it, without any operation's inputs. */
  readonly record?: RunRecord;
};

/**
 * The plan's held operations were not sent, so the Node is behind: either every operation was held
 * and nothing was pushed, or the run that was pushed completed without them.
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

/** The plan changed between the plan the command showed, or the digest it was given, and the apply. */
export class PlanChangedError extends FatalError {
  static override readonly code = 'plan-changed';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'PlanChangedError';
  }
}

/** The Hub pushed the run, but `apply` could not read it to follow it: the run goes on on the Node. */
export class RunUnreadError extends FatalError {
  static override readonly code = 'run-unread';
  static override readonly exitCode = EX_UNAVAILABLE;

  constructor(message: string) {
    super(message);
    this.name = 'RunUnreadError';
  }
}

// Whether the read may answer if tried again: the Hub could not be reached, or failed to answer.
const mayAnswerLater = (error: unknown): boolean =>
  error instanceof HubRequestError &&
  (error.problem.kind === 'unreachable' ||
    (error.problem.kind === 'unexpected' && error.problem.status >= 500));

// Reads `run`, trying again a poll later while the Hub may answer later, up to `runReadAttempts`.
// `signal` cuts short both the read and the wait before the next attempt, which then throw.
async function readRun(client: HubClient, run: string, signal: AbortSignal): Promise<RunRecord> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one attempt after another.
      return await client.run(run, { signal });
    } catch (error) {
      if (attempt >= runReadAttempts || !mayAnswerLater(error)) {
        throw error;
      }
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one attempt after another.
    await sleep(followPollMs, undefined, { signal });
  }
}

type Shown = Extract<PlanAnswer, { outcome: 'planned' }>;

/**
 * Plans, shows the plan, and, unless `--yes` is given, asks before it has the Hub push it, sending
 * the digest of the plan it showed, or the one `--digest` names. A plan with nothing to send is
 * applied without asking, as the Hub's `node apply` does. A plan whose digest is not the one
 * `--digest` names fails with `PlanChangedError` before it asks. A plan that changed before the
 * apply is shown and asked about again at a terminal; with `--yes`, `--digest`, or nobody to ask, it fails
 * with `PlanChangedError` and nothing pushed. Invoked by name, as an MCP tool call is, it never
 * asks: without `--yes` it gives the plan and its digest and pushes nothing, and with it, it gives
 * the run as soon as it is pushed, without following it. Otherwise it follows the run until its
 * record ends; the run's signal stops only the following, even within a read of the run or the wait
 * before it is tried again. A read of the run that the Hub could not
 * answer is tried again; when it still fails, `apply` gives the pushed run and fails with
 * `RunUnreadError`, as the run goes on on the Node.
 */
export const applyOnHub: ActionHandler<typeof applyCommand> = async (context) => {
  const { options, out, provided, signal } = context;
  const { client, invokedBy } = provided.hub;
  const byName = invokedBy === 'name';

  const approveJobs = options['approve-jobs'];
  const sudo = options['sudo-stdin'];
  if (sudo && (byName || !options.yes)) {
    throw new SudoInputError('Use --sudo-stdin --yes only on the command line.');
  }
  const planned = await client.plan({ approveJobs, sudo });
  if (planned.outcome === 'refused') {
    await out.results({
      behind: planned.behind,
      node: planned.node,
      outcome: 'refused',
      planRefusal: planned.refusal,
    });
    throw new PlanRefusedError(describePlanRefusal(planned.refusal, planned.node));
  }
  if (
    sudo &&
    (planned.plan.sudo !== true ||
      planned.node !== provided.hub.node ||
      planned.plan.node !== planned.node)
  ) {
    throw new SudoInputError('The Hub did not confirm support for sudo on this Node.');
  }
  await out.info(describePlan(planned.plan).join('\n'));
  if (byName && !options.yes) {
    await out.results({ ...shownOf(planned), outcome: 'planned' });
    return;
  }

  if (options.digest !== undefined && options.digest !== planned.digest) {
    // Asking would be about a plan the Hub would refuse to push.
    await out.results({ ...shownOf(planned), outcome: 'plan-changed' });
    throw new PlanChangedError(
      `The plan for ${planned.node} is not the one with digest ${options.digest}, so nothing was pushed. Check the plan now, and apply it with its digest, ${planned.digest}.`,
    );
  }

  let shown: Shown = planned;
  let answer: ApplyAnswer;
  for (;;) {
    const node = shown.node;
    if (needsNetworkApproval(shown.plan) && options.digest === undefined) {
      await out.results({ ...shownOf(shown), outcome: 'held' });
      throw new ApplyHeldError('Review the network plan and supply --digest before applying.');
    }
    if (shown.plan.recovery && !shown.plan.recovery.proof) {
      await out.results({ ...shownOf(shown), outcome: 'held' });
      throw new ApplyHeldError(shown.plan.recovery.detail);
    }
    if ((shown.plan.run.length > 0 || shown.plan.recovery) && !options.yes) {
      const go = await confirm(context, {
        default: false,
        message: shown.plan.recovery
          ? `Release the network hold and apply this plan to ${node}?`
          : `Push ${String(shown.plan.run.length)} operation(s) to ${node}?`,
        option: 'yes',
      });
      if (!go) {
        await out.info('Nothing was pushed.');
        await out.results({ ...shownOf(shown), outcome: 'declined' });
        return;
      }
    }
    // The request's signal is not given: an operator who stops waiting does not stop the push.
    answer = await client.apply(options.digest ?? shown.digest, {
      approveNetwork: needsNetworkApproval(shown.plan) ? true : undefined,
      approveJobs,
      sudoPassword: sudo ? await passwordFrom(context.host, byName, options.yes) : undefined,
    });
    if (answer.outcome !== 'plan-changed') {
      break;
    }
    await out.info(
      [
        `The plan for ${node} changed since it was shown; nothing was pushed. The plan now:`,
        ...describePlan(answer.plan),
      ].join('\n'),
    );
    if (options.yes || options.digest !== undefined || byName || !context.interactive) {
      await out.results({ ...shownOf(answer), outcome: 'plan-changed' });
      throw new PlanChangedError(
        `The plan for ${node} changed between the plan and the apply, so the Hub pushed nothing. Check the plan now, and apply it with its digest, ${answer.digest}.`,
      );
    }
    shown = { ...answer, outcome: 'planned' };
  }

  const node = answer.node;
  if (answer.outcome === 'refused') {
    await out.results({
      behind: answer.behind,
      node,
      outcome: 'refused',
      planRefusal: answer.refusal,
    });
    throw new PlanRefusedError(describePlanRefusal(answer.refusal, node));
  }
  const result = shownOf(answer);
  if (
    (answer.outcome === 'nothing-to-do' ||
      answer.outcome === 'pushed' ||
      answer.outcome === 'held') &&
    answer.plan.recovery?.proof
  ) {
    await out.info(`Network hold released on ${node}.`);
  }
  switch (answer.outcome) {
    case 'nothing-to-do': {
      await out.info(
        answer.behind === null
          ? `${node} matches its configuration; nothing pushed.`
          : `${node} matches its configuration; nothing pushed. It stays behind: a run or a newer record holds it.`,
      );
      await out.results({ ...result, outcome: 'nothing-to-do' });
      return;
    }
    case 'held': {
      await out.info(describeAllHeld(answer.held, node, answer.behind));
      await out.results({ ...result, outcome: 'held' });
      failForSudo(sudoOutcome(answer.plan));
      if (splitHolds(answer.held).owed.length === 0) {
        return;
      }
      throw new ApplyHeldError(`Every operation for ${node} is held back; none was sent.`);
    }
    case 'not-pushed': {
      await out.results({ ...result, outcome: 'not-pushed', refusal: answer.refusal });
      throw new ApplyNotPushedError(describeNotPushed(answer.refusal, node, answer.behind));
    }
    case 'pushed': {
      break;
    }
    default: {
      return answer satisfies never;
    }
  }

  await out.info(`Pushed run ${answer.run} to ${node}.`);
  if (byName) {
    await out.results({ ...result, outcome: 'pushed', run: answer.run });
    return;
  }
  const descriptions = new Map(
    answer.plan.run.map(({ description, operation }) => [operation.id, description]),
  );
  let followed: FollowResult | { readonly kind: 'stopped'; readonly record?: RunRecord };
  // The record last read, which a stop within a read gives as the following's last.
  let last: RunRecord | undefined;
  // Thrown in place of a read's failure when the stop cut the read, or the wait to read it again,
  // short, so only that ends the following as stopped, and any other failure still surfaces.
  const stoppedWithinRead = Symbol('stopped within a read');
  try {
    followed = await followRun(
      {
        get: async (run) => {
          try {
            last = await readRun(client, run, signal);
            return last;
          } catch (error) {
            throw signal.aborted ? stoppedWithinRead : error;
          }
        },
      },
      answer.run,
      {
        changed: async (operation) => out.info(describeOperationChange(operation, descriptions)),
        pollMs: followPollMs,
        signal,
      },
    );
  } catch (error) {
    if (error !== stoppedWithinRead) {
      if (!(error instanceof HubRequestError)) {
        throw error;
      }
      await out.results({ ...result, outcome: 'pushed', run: answer.run });
      throw new RunUnreadError(
        `${requestFailure(error).message} Run ${answer.run} was pushed and goes on on ${node}; read it with handspike state --run ${answer.run}.`,
      );
    }
    // A stop within a read of the run, or the wait to read it again, is a stop between reads.
    followed = { kind: 'stopped', ...(last === undefined ? {} : { record: last }) };
  }
  const sudoResult = sudoOutcome(answer.plan, followed.record);
  await out.results({
    ...result,
    ...sudoResult,
    outcome: followed.kind,
    ...(followed.record === undefined ? {} : { record: followed.record }),
    run: answer.run,
  });
  if (followed.kind === 'stopped') {
    await out.info(`Stopped following run ${answer.run}; it goes on on ${node}.`);
    return;
  }
  failForSudo(sudoResult);
  const { owed, staged } = splitHolds(answer.held);
  const ending = describeRunEnding(
    followed.record,
    node,
    answer.behind,
    owed.length,
    staged.length,
  );
  await out.info(ending.lines.join('\n'));
  if (ending.failure?.kind === 'not-completed') {
    throw new RunNotCompletedError(ending.failure.message);
  }
  if (ending.failure?.kind === 'held') {
    throw new ApplyHeldError(ending.failure.message);
  }
};

// The fields of the result every planned outcome carries.
const shownOf = ({
  behind,
  digest,
  node,
  plan,
}: Pick<Shown, 'behind' | 'digest' | 'node' | 'plan'>) => ({
  behind,
  digest,
  node,
  plan,
  ...sudoOutcome(plan),
});
