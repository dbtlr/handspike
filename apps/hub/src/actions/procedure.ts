import type { Database } from 'bun:sqlite';

import type { NodeIdentity } from '@handspike/api/identity.js';
import { EX_DATAERR, EX_TEMPFAIL, FatalError, UsageError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';
import type { z } from 'zod';

import Package from '../../package.json' with { type: 'json' };
import type {
  procedurePlanCommand,
  procedureRollbackCommand,
  procedureRunCommand,
  procedureStatusCommand,
} from '../commands/procedure.js';
import type { MachineChoice } from '../database/attempts.js';
import { openExistingDatabase } from '../database/open.js';
import { procedureStore } from '../database/procedures.js';
import type { ProcedureRunIdentity, ProcedureRunRecord } from '../database/procedures.js';
import { localHub } from '../local/client.js';
import type { MachineChoices } from '../procedures/machines.js';
import { ProcedureRefusedError } from '../procedures/operations.js';
import { describeProcedurePlan, planProcedure } from '../procedures/plan.js';
import { describeRollbackPlan, planRollback } from '../procedures/rollback-plan.js';
import {
  describeRollback,
  describeRollbackStage,
  rollbackStatus,
  rollbackSummary,
} from '../procedures/rollback-status.js';
import type { RollbackStatus } from '../procedures/rollback-status.js';
import type { startAnswerSchema } from '../procedures/start.js';
import {
  describeCatchUp,
  describeStage,
  describeStatus,
  describeSummary,
  procedureStatus,
  summaryOf,
} from '../procedures/status.js';
import type { ProcedureStatus, ProcedureSummary } from '../procedures/status.js';
import { databasePathFrom, requiredFleetCheckout } from './serve.js';

// `handspike-hub procedure`: `plan` reads the folder and the database, and changes nothing. `run`
// and `rollback` hand the approved plan to the serving Hub, which runs it, and follow its record in the
// database. `status` reads that record.

/** A run, with the rollback that followed it. */
type WithRollback = ProcedureStatus & { readonly rollback?: RollbackStatus };

/** A start that the serving Hub answered with nothing started. */
type NotStarted =
  | { readonly outcome: 'plan-changed'; readonly procedure: string }
  | {
      readonly outcome: 'refused';
      readonly procedure: string;
      readonly problems: readonly string[];
    };

/** What `procedure run` writes to stdout. */
export type ProcedureRunResult =
  | NotStarted
  /** `running` when the command was interrupted while the procedure, or its rollback, goes on. */
  | { readonly outcome: ProcedureStatus['state']; readonly run: WithRollback };

/** What `procedure rollback` writes to stdout. */
export type ProcedureRollbackResult =
  | NotStarted
  /** `running` when the command was interrupted while the rollback goes on. */
  | {
      readonly outcome: RollbackStatus['state'];
      readonly procedure: string;
      readonly rollback: RollbackStatus;
    };

/**
 * What `procedure status` writes to stdout: the latest thing every procedure did, or all of the
 * latest run of one with the latest rollback since.
 */
export type ProcedureStatusResult = readonly ProcedureSummary[] | WithRollback;

/** `--with` names one input, or `--machine` one Node, more than once. */
export class RepeatedInputError extends UsageError {
  static override readonly code = 'repeated-input';

  constructor(name: string, option = '--with', what = 'input') {
    super(`${option} gives ${name} more than once. Give each ${what} one value.`);
    this.name = 'RepeatedInputError';
  }
}

/** `procedure plan --rollback` with an option that only a run takes. */
export class RollbackOptionError extends UsageError {
  static override readonly code = 'rollback-option';

  constructor(names: readonly string[]) {
    super(
      `--rollback takes no ${names.join(' or ')}: a rollback covers the whole attempt, with the input values of its latest run.`,
    );
    this.name = 'RollbackOptionError';
  }
}

/** The approved plan is not the one the serving Hub makes now, or a Node failed a check. */
export class ProcedureNotStartedError extends FatalError {
  static override readonly code = 'procedure-not-started';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(message: string) {
    super(message);
    this.name = 'ProcedureNotStartedError';
  }
}

/** The procedure started and stopped before its last stage completed, or its rollback stopped. */
export class ProcedureStoppedError extends FatalError {
  static override readonly code = 'procedure-stopped';
  static override readonly exitCode = EX_DATAERR;

  constructor(message: string) {
    super(message);
    this.name = 'ProcedureStoppedError';
  }
}

/** The Hub holds no run of the procedure. */
export class ProcedureNotRunError extends FatalError {
  static override readonly code = 'procedure-not-run';
  static override readonly exitCode = EX_DATAERR;

  constructor(name: string) {
    super(
      `${name} has not run on this Hub. handspike-hub procedure status lists the procedures that have.`,
    );
    this.name = 'ProcedureNotRunError';
  }
}

function inputsFrom(
  given: readonly { readonly name: string; readonly value: string }[] = [],
): ReadonlyMap<string, string> {
  const inputs = new Map<string, string>();
  for (const { name, value } of given) {
    if (inputs.has(name)) {
      throw new RepeatedInputError(name);
    }
    inputs.set(name, value);
  }
  return inputs;
}

function machinesFrom(
  given: readonly { readonly machine: MachineChoice; readonly node: NodeIdentity }[] = [],
): MachineChoices {
  const machines = new Map<NodeIdentity, MachineChoice>();
  for (const { machine, node } of given) {
    if (machines.has(node)) {
      throw new RepeatedInputError(node, '--machine', 'Node');
    }
    machines.set(node, machine);
  }
  return machines;
}

export const planForProcedure: ActionHandler<typeof procedurePlanCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const inputs = inputsFrom(options.with);
  const machines = machinesFrom(options.machine);
  const ofRuns = (['with', 'from', 'on-failure'] as const).filter(
    (name) => options[name] !== undefined && !(name === 'with' && inputs.size === 0),
  );
  if (options.rollback && ofRuns.length > 0) {
    throw new RollbackOptionError(ofRuns.map((name) => `--${name}`));
  }
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  const settings = { checkout, database, version: Package.version };
  try {
    if (options.rollback) {
      const plan = await planRollback(settings, args.procedure, machines);
      await out.results(plan);
      await out.info(describeRollbackPlan(plan).join('\n'));
      return;
    }
    const plan = await planProcedure(settings, {
      from: options.from,
      inputs,
      machines,
      onFailure: options['on-failure'],
      procedure: args.procedure,
    });
    await out.results(plan);
    await out.info(describeProcedurePlan(plan).join('\n'));
  } finally {
    database.close();
  }
};

/** How often the command reads the run's record. */
const followPollMs = 500;

type Followed = {
  readonly state: ProcedureStatus['state'];
  readonly stages: readonly { readonly state: string }[];
};

// Follows a record through `read` until it ends or `signal` aborts, and says each stage as it ends.
async function follow<Status extends Followed>({
  isOver,
  read,
  signal,
  stageEnded,
}: {
  /** Whether nothing more is to come of a stage. */
  readonly isOver: (stage: Status['stages'][number], status: Status) => boolean;
  readonly read: () => Status;
  readonly signal: AbortSignal;
  readonly stageEnded: (stage: Status['stages'][number]) => Promise<void>;
}): Promise<Status> {
  const aborted = Promise.withResolvers<void>();
  const abort = () => aborted.resolve();
  signal.addEventListener('abort', abort, { once: true });
  let said = 0;
  try {
    for (;;) {
      const status = read();
      for (const stage of status.stages.slice(said)) {
        if (!isOver(stage, status)) {
          break;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- the stages are said in order.
        await stageEnded(stage);
        said += 1;
      }
      if (status.state !== 'running' || signal.aborted) {
        return status;
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- one read after another.
      await Promise.race([Bun.sleep(followPollMs), aborted.promise]);
    }
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

const isEnded = ({ state }: { readonly state: string }): boolean =>
  state === 'completed' || state === 'stopped';

type Out = Pick<Parameters<ActionHandler<typeof procedureRunCommand>>[0]['out'], 'info'>;

type Following = { readonly out: Out; readonly signal: AbortSignal };

async function followRun(
  database: Database,
  run: ProcedureRunIdentity,
  { out, signal }: Following,
): Promise<WithRollback> {
  const store = procedureStore(database);
  const status = await follow({
    isOver: isEnded,
    read: () => procedureStatus(database, store.get(run)!),
    signal,
    stageEnded: async (stage) => out.info(describeStage(stage).join('\n')),
  });
  // A run and the rollback that its failed step starts are recorded together.
  const rollback = status.state === 'stopped' ? store.rollbackUnder(run) : undefined;
  if (rollback === undefined) {
    return status;
  }
  await out.info('Rolling back.');
  return {
    ...status,
    rollback: await followRollback(database, rollback.identity, { out, signal }),
  };
}

/** Follows a rollback, and says each stage as it ends. */
async function followRollback(
  database: Database,
  rollback: ProcedureRunIdentity,
  { out, signal }: Following,
): Promise<RollbackStatus> {
  const store = procedureStore(database);
  return follow({
    // A rollback that ended names what it did not reach too, which is all still in place.
    isOver: (stage, { state }) =>
      isEnded(stage) ||
      stage.state === 'left-in-place' ||
      stage.state === 'delivered' ||
      state !== 'running',
    read: () => rollbackStatus(database, store.getRollback(rollback)!),
    signal,
    stageEnded: async (stage) => out.info(describeRollbackStage(stage).join('\n')),
  });
}

/** How a stopped run ended, for the operator, with its rollback when one followed. */
function describeStop({ procedure, reason = '', rollback, stages }: WithRollback): string {
  if (rollback !== undefined) {
    return rollback.state === 'completed'
      ? `${procedure} stopped and was rolled back.`
      : `${procedure} stopped, and its rollback stopped. ${rollback.reason ?? ''}`;
  }
  const left = stages.filter(({ state }) => state === 'pending').map(({ name }) => name);
  return `${procedure} stopped. ${reason}${left.length === 0 ? '' : ` Not started: ${left.join(', ')}.`}`;
}

/**
 * What the serving Hub started, a run or a rollback. Otherwise writes what `answer` says to stdout and
 * throws why nothing started, which is `changed` for a digest of another plan.
 */
async function startedBy(
  answer: z.output<typeof startAnswerSchema>,
  {
    changed,
    procedure,
    what,
  }: {
    readonly changed: string;
    readonly procedure: string;
    /** What did not start, for the operator. */
    readonly what: string;
  },
  out: { readonly results: (result: NotStarted) => Promise<void> },
): Promise<ProcedureRunIdentity> {
  if (answer.outcome === 'started') {
    return answer.run;
  }
  if (answer.outcome === 'invalid') {
    throw new ProcedureRefusedError(answer.detail);
  }
  if (answer.outcome === 'plan-changed') {
    await out.results({ outcome: 'plan-changed', procedure });
    throw new ProcedureNotStartedError(changed);
  }
  const { problems } = answer;
  await out.results({ outcome: 'refused', problems, procedure });
  throw new ProcedureNotStartedError(
    `${what} did not start, and nothing changed. ${problems.join(' ')}`,
  );
}

/**
 * Has the serving Hub start the plan the digest names, and follows the run. The signal stops only
 * the following: the serving Hub goes on.
 */
export const runProcedure: ActionHandler<typeof procedureRunCommand> = async ({
  args: { procedure },
  host,
  options,
  out,
  signal,
}) => {
  const inputs = inputsFrom(options.with);
  const machines = machinesFrom(options.machine);
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const answer = await localHub(databasePath, Package.version).startProcedure(procedure, {
      digest: options.digest,
      from: options.from,
      inputs: Object.fromEntries(inputs),
      machines: Object.fromEntries(machines),
      onFailure: options['on-failure'],
    });
    const run = await startedBy(
      answer,
      {
        changed: `${procedure} did not start: the digest is not the plan you reviewed for these inputs, this start, this failure choice and these machines, or the Fleet configuration changed since. Review a new plan with handspike-hub procedure plan ${procedure}.`,
        procedure,
        what: procedure,
      },
      out,
    );
    await out.info(`Started ${procedure}.`);
    const status = await followRun(database, run, { out, signal });
    const goesOn = status.state === 'running' || status.rollback?.state === 'running';
    await out.results({ outcome: goesOn ? 'running' : status.state, run: status });
    if (goesOn) {
      await out.info(
        `Stopped following ${procedure}; ${status.rollback === undefined ? 'it' : 'its rollback'} goes on. Read it with handspike-hub procedure status ${procedure}.`,
      );
      return;
    }
    if (status.state === 'stopped') {
      throw new ProcedureStoppedError(describeStop(status));
    }
    await out.info([`${procedure} completed.`, ...describeCatchUp(status)].join('\n'));
  } finally {
    database.close();
  }
};

/** Has the serving Hub start the rollback the digest names, and follows it as `runProcedure` does. */
export const rollBackProcedure: ActionHandler<typeof procedureRollbackCommand> = async ({
  args: { procedure },
  host,
  options: { database: given, digest, machine },
  out,
  signal,
}) => {
  const machines = machinesFrom(machine);
  const databasePath = databasePathFrom(host, given);
  const database = openExistingDatabase(databasePath);
  try {
    const hub = localHub(databasePath, Package.version);
    const rollback = await startedBy(
      await hub.startRollback(procedure, { digest, machines: Object.fromEntries(machines) }),
      {
        changed: `The rollback of ${procedure} did not start: the digest is not the plan the Hub makes now. What is in place, a Node's pairing or the Fleet configuration may have changed since, or --machine differs. Review a new plan with handspike-hub procedure plan ${procedure} --rollback.`,
        procedure,
        what: `The rollback of ${procedure}`,
      },
      out,
    );
    await out.info(`Started the rollback of ${procedure}.`);
    const status = await followRollback(database, rollback, { out, signal });
    await out.results({ outcome: status.state, procedure, rollback: status });
    if (status.state === 'running') {
      await out.info(
        `Stopped following the rollback of ${procedure}; it goes on. Read it with handspike-hub procedure status ${procedure}.`,
      );
      return;
    }
    if (status.state === 'stopped') {
      throw new ProcedureStoppedError(
        `The rollback of ${procedure} stopped. ${status.reason ?? ''}`,
      );
    }
    await out.info(`${procedure} was rolled back.`);
  } finally {
    database.close();
  }
};

export const showProcedures: ActionHandler<typeof procedureStatusCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const store = procedureStore(database);
    if (args.procedure === undefined) {
      const all = store.list().map((run) => {
        const rollback = store.latestRollback(run.procedure);
        return rollback === undefined
          ? summaryOf(run)
          : rollbackSummary(run.procedure, rollbackStatus(database, rollback));
      });
      await out.results(all);
      await out.info(
        all.length === 0 ? 'No procedure has run.' : all.map(describeSummary).join('\n'),
      );
      return;
    }
    const latest: ProcedureRunRecord | undefined = store.latest(args.procedure);
    if (latest === undefined) {
      throw new ProcedureNotRunError(args.procedure);
    }
    const status = procedureStatus(database, latest);
    const recorded = store.latestRollback(args.procedure);
    const rollback = recorded && rollbackStatus(database, recorded);
    await out.results({ ...status, ...(rollback !== undefined && { rollback }) });
    await out.info(
      [
        ...describeStatus(status),
        ...(rollback === undefined ? [] : describeRollback(rollback)),
      ].join('\n'),
    );
  } finally {
    database.close();
  }
};
