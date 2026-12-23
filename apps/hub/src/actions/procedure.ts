import type { Database } from 'bun:sqlite';

import { EX_DATAERR, EX_TEMPFAIL, FatalError, UsageError } from '@loomcli/core';
import type { ActionHandler } from '@loomcli/core';

import Package from '../../package.json' with { type: 'json' };
import type {
  procedurePlanCommand,
  procedureRunCommand,
  procedureStatusCommand,
} from '../commands/procedure.js';
import { openExistingDatabase } from '../database/open.js';
import { procedureStore } from '../database/procedures.js';
import type { ProcedureRunIdentity, ProcedureRunRecord } from '../database/procedures.js';
import { localHub } from '../local/client.js';
import { ProcedureRefusedError } from '../procedures/operations.js';
import { describeProcedurePlan, planProcedure } from '../procedures/plan.js';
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
// hands the approved plan to the serving Hub, which runs it, and follows its record in the
// database. `status` reads that record.

/** What `procedure run` writes to stdout. */
export type ProcedureRunResult =
  | { readonly outcome: 'plan-changed'; readonly procedure: string }
  | {
      readonly outcome: 'refused';
      readonly procedure: string;
      readonly problems: readonly string[];
    }
  /** `running` when the command was interrupted while the procedure goes on. */
  | { readonly outcome: ProcedureStatus['state']; readonly run: ProcedureStatus };

/** What `procedure status` writes to stdout: every procedure's latest run, or all of one. */
export type ProcedureStatusResult = readonly ProcedureSummary[] | ProcedureStatus;

/** `--with` names one input more than once. */
export class RepeatedInputError extends UsageError {
  static override readonly code = 'repeated-input';

  constructor(name: string) {
    super(`--with gives ${name} more than once. Give each input one value.`);
    this.name = 'RepeatedInputError';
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

/** The procedure started and stopped before its last stage completed. */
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

export const planForProcedure: ActionHandler<typeof procedurePlanCommand> = async ({
  args,
  host,
  options,
  out,
}) => {
  const inputs = inputsFrom(options.with);
  const checkout = await requiredFleetCheckout(host, options.fleet);
  const database = openExistingDatabase(databasePathFrom(host, options.database));
  try {
    const plan = await planProcedure(
      { checkout, database, version: Package.version },
      {
        from: options.from,
        inputs,
        onFailure: options['on-failure'],
        procedure: args.procedure,
      },
    );
    await out.results(plan);
    await out.info(describeProcedurePlan(plan).join('\n'));
  } finally {
    database.close();
  }
};

/** How often the command reads the run's record. */
const followPollMs = 500;

// Follows the record until the run ends or `signal` aborts, and says each stage as it ends.
async function follow(
  database: Database,
  run: ProcedureRunIdentity,
  {
    signal,
    stageEnded,
  }: {
    readonly signal: AbortSignal;
    readonly stageEnded: (stage: ProcedureStatus['stages'][number]) => Promise<void>;
  },
): Promise<ProcedureStatus> {
  const store = procedureStore(database);
  const aborted = Promise.withResolvers<void>();
  const abort = () => aborted.resolve();
  signal.addEventListener('abort', abort, { once: true });
  let said = 0;
  try {
    for (;;) {
      const status = procedureStatus(database, store.get(run)!);
      for (const stage of status.stages.slice(said)) {
        if (stage.state !== 'completed' && stage.state !== 'stopped') {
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
  const databasePath = databasePathFrom(host, options.database);
  const database = openExistingDatabase(databasePath);
  try {
    const answer = await localHub(databasePath, Package.version).startProcedure(procedure, {
      digest: options.digest,
      from: options.from,
      inputs: Object.fromEntries(inputs),
      onFailure: options['on-failure'],
    });
    if (answer.outcome === 'invalid') {
      throw new ProcedureRefusedError(answer.detail);
    }
    if (answer.outcome === 'plan-changed') {
      await out.results({ outcome: 'plan-changed', procedure });
      throw new ProcedureNotStartedError(
        `${procedure} did not start: the digest is not the plan you reviewed for these inputs, this start and this failure choice, or the Fleet configuration changed since. Review a new plan with handspike-hub procedure plan ${procedure}.`,
      );
    }
    if (answer.outcome === 'refused') {
      const { problems } = answer;
      await out.results({ outcome: 'refused', problems, procedure });
      throw new ProcedureNotStartedError(
        `${procedure} did not start, and nothing changed. ${problems.join(' ')}`,
      );
    }
    await out.info(`Started ${procedure}.`);
    const status = await follow(database, answer.run, {
      signal,
      stageEnded: async (stage) => out.info(describeStage(stage).join('\n')),
    });
    await out.results({ outcome: status.state, run: status });
    if (status.state === 'running') {
      await out.info(
        `Stopped following ${procedure}; it goes on. Read it with handspike-hub procedure status ${procedure}.`,
      );
      return;
    }
    if (status.state === 'stopped') {
      const left = status.stages.filter(({ state }) => state === 'pending').map(({ name }) => name);
      throw new ProcedureStoppedError(
        `${procedure} stopped. ${status.reason ?? ''}${left.length === 0 ? '' : ` Not started: ${left.join(', ')}.`}`,
      );
    }
    await out.info([`${procedure} completed.`, ...describeCatchUp(status)].join('\n'));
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
      const all = store.list().map(summaryOf);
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
    await out.results(status);
    await out.info(describeStatus(status).join('\n'));
  } finally {
    database.close();
  }
};
