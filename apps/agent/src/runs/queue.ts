import type { LogIdentity, RunIdentity } from '@handspike/api/identity.js';
import { maxHeldRuns, operationPayload, runPayloadSchema } from '@handspike/api/run.js';
import type {
  EntryPosition,
  RunOperation,
  RunPush,
  RunPushAnswer,
  RunWithdraw,
  RunWithdrawAnswer,
} from '@handspike/api/run.js';
import { redactString } from '@handspike/engine/capture/redact.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import type { Formula, Operation } from '@handspike/engine/formula/formula.js';
import { runOperations } from '@handspike/engine/formula/run.js';

import type { CheckInLoop } from '../report/check-in.js';
import type { LocalLog, LogEntry } from '../state/log.js';

// The runs the Agent holds (ADR-0044). The Hub pushes a run once; the Agent accepts it by logging
// it, keeps its operations' inputs in memory only, and works its runs one at a time in the order it
// accepted them. The current log's `run` entries are the only record of what it accepted or
// withdrew: a push or a withdrawal is answered from them, never from what is held in memory.
//
// Each push and withdrawal is decided and logged in one synchronous step, with no await between
// reading the log and appending to it, so the Agent serves one at a time and the two never disagree.
//
// An operation starts only once the Hub holds its `working` entry: the Agent appends the entry,
// reports promptly, and waits on the check-in loop's gate. When an operation ends, the Agent logs
// its status and reports. When every operation is decided, the Agent asks for a check-in, waits
// until its capture has logged what it found, and appends the run's `ended` entry.
//
// When the loop moves the log aside, the Agent lets the operation or program call that is working
// finish, starts nothing more, drops every run it holds, and writes nothing about them into the new
// log. When the Agent stops on purpose, it lets the operation or program call that is working
// finish and logs how it ended, starts nothing more, and leaves its runs to its next start.

/** What the run queue uses of the check-in loop. */
export type RunsLoop = Pick<
  CheckInLoop,
  'checkInLogged' | 'log' | 'onMovedAside' | 'reportNow' | 'untilHeld'
>;

/** An answer to a push or a withdrawal, with its HTTP status. */
export type RunAnswer<Body> = { readonly status: 200 | 202 | 409 | 503; readonly body: Body };

export type RunQueueOptions = {
  readonly loop: RunsLoop;
  /** The formulas the Agent carries operations out with: its built-in ones. */
  readonly formulas: ReadonlyMap<string, Formula>;
  /**
   * The executor operations act through: the local one. It is not cancelled when the Agent stops,
   * since the operation or program call that is working then finishes (ADR-0044).
   */
  readonly executor: Executor;
  /** The backup folder of a run that starts now. */
  readonly backupDir: () => string;
  /**
   * The runs the log held as accepted and not ended at start, whose operations
   * `settleRunsAtStart` has ended. Their `ended` entries are appended first, once the capture of
   * the check-in at start has logged what it found.
   */
  readonly endAtStart: readonly RunIdentity[];
  readonly clock: () => Date;
  /** Says one line when a run cannot go on for a cause other than a move aside or a stop. */
  readonly warn: (message: string) => void;
  /**
   * Stops the queue: nothing more starts, the operation that is working finishes and is logged,
   * and no run is ended; the next start ends them.
   */
  readonly signal: AbortSignal;
};

export type RunQueue = {
  /** Answers a push in ADR-0044's fixed order, accepting the run when nothing refuses it. */
  readonly push: (push: RunPush) => RunAnswer<RunPushAnswer>;
  /** Answers a withdrawal: the run's acceptance when the log holds it, else a new `withdrawn` entry. */
  readonly withdraw: (withdrawal: RunWithdraw) => RunAnswer<RunWithdrawAnswer>;
  /** How many runs the Agent holds, counting the one it works. */
  readonly held: () => number;
  /** Resolves when no run is worked or waits. */
  readonly idle: () => Promise<void>;
};

// A run the Agent holds: accepted under `log`, with its operations as pushed.
type HeldRun = {
  readonly run: RunIdentity;
  readonly log: LogIdentity;
  readonly operations: readonly RunOperation[];
  /** Set when the log is moved aside: nothing more of the run starts or is logged. */
  dropped: boolean;
};

// Thrown from the runner's hooks to stop a run without logging anything more about it.
class RunStoppedError extends Error {
  constructor() {
    super('The run stopped.');
    this.name = 'RunStoppedError';
  }
}

/** The engine's operation for a pushed one, carrying whether it is attended or a barrier. */
export function engineOperation(pushed: RunOperation): Operation {
  return {
    attended: pushed.attended,
    barrier: pushed.barrier,
    formula: pushed.formula,
    formulaVersion: pushed.formulaVersion,
    id: pushed.id,
    inputs: pushed.inputs,
    requires: pushed.requires,
  };
}

// The first `run` entry of each event the log holds for `run`.
function runEvents(log: LocalLog, run: string): ReadonlyMap<string, LogEntry> {
  const events = new Map<string, LogEntry>();
  for (const entry of log.runEntries(run)) {
    const payload = entry.kind === 'run' ? runPayloadSchema.safeParse(entry.payload) : undefined;
    if (payload?.success === true && !events.has(payload.data.event)) {
      events.set(payload.data.event, entry);
    }
  }
  return events;
}

// Whether a wait on a check-in's capture ended with the capture logged, rather than rejected.
async function captureLogged(waiting: Promise<void>): Promise<boolean> {
  try {
    await waiting;
    return true;
  } catch {
    return false;
  }
}

const positionOf = (log: LocalLog, entry: LogEntry): EntryPosition => ({
  digest: entry.digest,
  log: log.identity.identity,
  sequence: entry.sequence,
});

/**
 * Starts the run queue over the check-in loop. Call it in the same turn as `startCheckIns`, so the
 * runs held at start end after the capture of the check-in at start.
 */
export function startRunQueue(options: RunQueueOptions): RunQueue {
  const { loop, signal } = options;
  let held: HeldRun[] = [];
  let working: Promise<void> | undefined;

  const now = (): string => options.clock().toISOString();
  const append = (log: LocalLog, kind: 'operation' | 'run', payload: LogEntry['payload']) =>
    log.append({ kind, occurredAt: now(), payload });

  loop.onMovedAside(() => {
    for (const run of held) {
      run.dropped = true;
    }
    held = [];
  });

  // The runs held at start end once the capture of the check-in at start has logged, in the log
  // they were accepted in; asked for now, before that check-in's capture starts.
  const startLog = loop.log();
  const startCapture =
    options.endAtStart.length > 0 ? captureLogged(loop.checkInLogged()) : undefined;

  async function endStartRuns(captured: Promise<boolean>): Promise<void> {
    // When the log moved aside, or the Agent stops, its next start ends these runs.
    if (!(await captured) || signal.aborted || loop.log() !== startLog) {
      return;
    }
    for (const run of options.endAtStart) {
      append(startLog, 'run', { event: 'ended', run });
    }
    loop.reportNow();
  }

  // Works the runs held, one at a time in the order accepted, after the runs held at start end.
  // It clears `working` in the same turn as its last look at `held`, so no push falls between.
  async function work(): Promise<void> {
    await Promise.resolve();
    if (startCapture !== undefined) {
      await endStartRuns(startCapture);
    }
    for (let next = held[0]; next !== undefined && !signal.aborted; next = held[0]) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time (ADR-0044).
        await carryOut(next);
      } catch (error) {
        if (!(error instanceof RunStoppedError) && !signal.aborted && !next.dropped) {
          options.warn(
            `Run ${next.run} could not go on: ${error instanceof Error ? error.message : String(error)}. The Agent ends it at its next start.`,
          );
        }
      }
      if (held[0] === next) {
        held.shift();
      }
    }
    working = undefined;
  }

  const kick = (): void => {
    working ??= work();
  };

  // Carries out one run's operations, logging each status, then ends it after a capture.
  async function carryOut(run: HeldRun): Promise<void> {
    const log = loop.log();
    if (run.dropped || log.identity.identity !== run.log) {
      return;
    }
    // Whether nothing more of the run may start.
    const stopping = (): boolean => run.dropped || signal.aborted;
    // The pushed identities by the identity the runner reports, which it redacts; in push order.
    const pushed = new Map<string, string[]>();
    for (const { id } of run.operations) {
      const reported = redactString(id);
      pushed.set(reported, [...(pushed.get(reported) ?? []), id]);
    }
    // The operation whose gate did not open: it never started, so its result is not logged.
    let gated: string | undefined;
    await runOperations(
      {
        backupDir: options.backupDir(),
        ended: (result) => {
          // A dropped run's log is gone, and an operation whose gate did not open never started.
          if (run.dropped || result.id === gated) {
            throw new RunStoppedError();
          }
          const operation = pushed.get(result.id)?.shift() ?? result.id;
          append(
            log,
            'operation',
            operationPayload({ operation, run: run.run, status: result.status }, result.detail),
          );
          loop.reportNow();
        },
        executor: options.executor,
        formulas: options.formulas,
        secrets: [],
        starting: async (id) => {
          if (stopping()) {
            gated = id;
            throw new RunStoppedError();
          }
          const entry = append(log, 'operation', {
            operation: id,
            run: run.run,
            status: 'working',
          });
          loop.reportNow();
          try {
            await loop.untilHeld(run.log, entry.sequence);
          } catch (error) {
            gated = id;
            throw error;
          }
          if (stopping()) {
            gated = id;
            throw new RunStoppedError();
          }
        },
      },
      run.operations.map(engineOperation),
    );
    if (stopping()) {
      return;
    }
    try {
      await loop.checkInLogged();
    } catch {
      // The log moved aside, or the Agent stops: nothing more is logged about the run.
      return;
    }
    if (stopping() || loop.log() !== log) {
      return;
    }
    append(log, 'run', { event: 'ended', run: run.run });
    loop.reportNow();
  }

  if (startCapture !== undefined) {
    kick();
  }

  return {
    held: () => held.length,
    idle: async () => {
      await working;
    },
    push: (push) => {
      const log = loop.log();
      if (push.log !== log.identity.identity) {
        return { body: { code: 'log_changed' }, status: 409 };
      }
      const events = runEvents(log, push.run);
      const accepted = events.get('accepted');
      if (accepted !== undefined) {
        return {
          body: { entry: positionOf(log, accepted), outcome: 'accepted', run: push.run },
          status: 202,
        };
      }
      if (events.has('withdrawn')) {
        return { body: { code: 'withdrawn' }, status: 409 };
      }
      if (held.length >= maxHeldRuns) {
        return { body: { code: 'too_many_runs' }, status: 503 };
      }
      const entry = append(log, 'run', {
        event: 'accepted',
        operations: push.operations.map((operation) => operation.id),
        run: push.run,
      });
      held.push({
        dropped: false,
        log: log.identity.identity,
        operations: push.operations,
        run: push.run,
      });
      loop.reportNow();
      kick();
      return {
        body: { entry: positionOf(log, entry), outcome: 'accepted', run: push.run },
        status: 202,
      };
    },
    withdraw: (withdrawal) => {
      const log = loop.log();
      if (withdrawal.log !== log.identity.identity) {
        return { body: { code: 'log_changed' }, status: 409 };
      }
      const accepted = runEvents(log, withdrawal.run).get('accepted');
      if (accepted !== undefined) {
        return {
          body: { entry: positionOf(log, accepted), outcome: 'accepted', run: withdrawal.run },
          status: 200,
        };
      }
      const entry = append(log, 'run', { event: 'withdrawn', run: withdrawal.run });
      loop.reportNow();
      return {
        body: { entry: positionOf(log, entry), outcome: 'withdrawn', run: withdrawal.run },
        status: 200,
      };
    },
  };
}
