import { capturedVersions, knownVersions } from '@handspike/api/activity.js';
import type { LogIdentity, RunIdentity } from '@handspike/api/identity.js';
import type { NetworkBarrier, NetworkCall } from '@handspike/api/network.js';
import { maxHeldRuns, operationPayload, runPayloadSchema } from '@handspike/api/run.js';
import type {
  AgentEnding,
  EntryPosition,
  RunOperation,
  RunPush,
  RunPushAnswer,
  RunWithdraw,
  RunWithdrawAnswer,
} from '@handspike/api/run.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { authorizeSudo, discoveryExecutor } from '@handspike/engine/executor/sudo.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { RunEndedError, runOperations } from '@handspike/engine/formula/run.js';
import type { RunContext } from '@handspike/engine/formula/run.js';
import { keptPackage, packageFormula } from '@handspike/engine/formulas/packages.js';
import { appliedPolicy, policyId } from '@handspike/engine/formulas/updates.js';
import { authorizationHold } from '@handspike/engine/formulas/upgrades.js';
import { checkFullPasswordlessSudo } from '@handspike/engine/inventory/permissions.js';
import { packageKey } from '@handspike/engine/packages/schema.js';

import type { CheckInLoop } from '../report/check-in.js';
import type { scriptChecks } from '../report/scripts.js';
import type { KeptStore } from '../state/kept.js';
import type { LocalLog, LogEntry } from '../state/log.js';
import { agentActivity } from './activity.js';
import { networkGate } from './network.js';
import type { NetworkOptions } from './network.js';
import { checkPackages } from './updates.js';

// The runs the Agent holds. The Hub pushes a run once; the Agent accepts it by logging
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
// What an operation that ends leaves for its thing's desired state is written to the
// kept store before its status is logged, so a crash never leaves a completed operation whose
// desired state was not kept. A store that cannot be written ends the Agent there, as any entry that
// cannot be appended does: the run is left unended, and the next start ends it from the log. The kept state is the Node's, not the log's, so an operation that finishes
// after a move aside still keeps it.
//
// When an answer ends a run, because the procedure it belongs to stopped while the Node was away, the
// operation that is working finishes, and every one not started is logged as skipped.
//
// When the loop moves the log aside, the Agent lets the operation or program call that is working
// finish, starts nothing more, drops every run it holds, and writes nothing about them into the new
// log. When the Agent stops on purpose, it lets the operation or program call that is working
// finish and logs how it ended, starts nothing more, and leaves its runs to its next start.

/** What the run queue uses of the check-in loop. */
export type RunsLoop = Pick<
  CheckInLoop,
  | 'checkInLogged'
  | 'dropDrift'
  | 'fail'
  | 'log'
  | 'onEndRuns'
  | 'onMovedAside'
  | 'reportNow'
  | 'untilHeld'
>;

/** What the run queue uses of the kept desired state. */
export type KeptWriter = Pick<KeptStore, 'apply'> &
  Partial<Pick<KeptStore, 'all' | 'checkedAt' | 'checked' | 'packageNeeds' | 'packageSudo'>>;

/** Carries out a run's operations, as `runOperations` does. */
export type Runner = (context: RunContext, operations: readonly RunOperation[]) => Promise<unknown>;

/** An answer to a push or a withdrawal, with its HTTP status. */
export type RunAnswer<Body> = {
  readonly status: 200 | 202 | 409 | 503;
  readonly body: Body | AgentEnding;
};

export type RunQueueOptions = {
  readonly network?: NetworkOptions;
  readonly authorize?: typeof authorizeSudo;
  readonly loop: RunsLoop;
  /** The formulas the Agent carries operations out with: its built-in ones. */
  readonly formulas: ReadonlyMap<string, Formula>;
  /**
   * The executor operations act through: the local one. It is not cancelled when the Agent stops,
   * since the operation or program call that is working then finishes.
   */
  readonly executor: Executor;
  /** Where what each operation leaves for its thing's desired state is kept. */
  readonly kept: KeptWriter;
  readonly scripts?: ReturnType<typeof scriptChecks> | undefined;
  /** Carries out each run's operations; `runOperations` when absent. Tests give their own. */
  readonly runner?: Runner;
  /** The backup folder of a run that starts now. */
  readonly backupDir: () => string;
  /**
   * The runs the log held as accepted and not ended at start, whose operations
   * `settleRunsAtStart` has ended. Their `ended` entries are appended first, once the capture of
   * the check-in at start has logged what it found.
   */
  readonly endAtStart: readonly RunIdentity[];
  readonly clock: () => Date;
  /**
   * Stops the queue: nothing more starts, the operation that is working finishes and is logged,
   * and no run is ended; the next start ends them.
   */
  readonly signal: AbortSignal;
};

export type RunQueue = {
  readonly network: (request: NetworkCall) => Promise<boolean>;
  readonly networkHeld: () => boolean;
  /** The network change the Agent holds after, for its reports to name. */
  readonly networkHold: () => NetworkBarrier | undefined;
  /** The check-in loop waits on independent work only. A Hub run may itself be waiting on the loop. */
  readonly scheduled: () => Promise<void>;
  /** Answers a push in a fixed order, accepting the run when nothing refuses it. */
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
  sudoPassword?: string | undefined;
  readonly access: AbortController;
  readonly run: RunIdentity;
  readonly log: LogIdentity;
  readonly operations: readonly RunOperation[];
  /** Set when the log is moved aside: nothing more of the run starts or is logged. */
  dropped: boolean;
  /** Set when the Hub ends the run: no further operation of it starts, and each is logged skipped. */
  ended: boolean;
};

/** The detail of an operation the Agent skips because the Hub ended its run. */
export const endedByHubDetail =
  'The procedure stopped while the Node was away, so the Agent did not start this step.';

// Thrown from the runner's hooks to stop a run without logging anything more about it.
class RunStoppedError extends Error {
  constructor() {
    super('The run stopped.');
    this.name = 'RunStoppedError';
  }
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

// Waits for a check-in's capture to end, logged or not: a capture that throws has logged what it
// could, and the run still ends; a move aside or a stop is told apart afterwards.
async function captureEnded(waiting: Promise<void>): Promise<void> {
  try {
    await waiting;
  } catch {
    // Settled either way; the caller checks for a move aside or a stop.
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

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
  let updating: Promise<void> | undefined;
  let deferred = false;
  // Set once the Agent ends over a failure: nothing more starts or is logged.
  let ending = false;
  const isEnding = (): boolean => ending;

  const now = (): string => options.clock().toISOString();
  const gate = options.network && networkGate(options.network, loop, signal, now);
  const append = (log: LocalLog, kind: 'operation' | 'run', payload: LogEntry['payload']) =>
    log.append({ kind, occurredAt: now(), payload });

  const release = () => {
    for (const run of held) {
      delete run.sudoPassword;
      run.access.abort();
    }
  };
  signal.addEventListener('abort', release, { once: true });
  loop.onMovedAside(() => {
    for (const run of held) {
      run.dropped = true;
      run.access.abort();
      delete run.sudoPassword;
    }
    held = [];
  });

  loop.onEndRuns((runs) => {
    for (const run of held) {
      run.ended ||= runs.includes(run.run);
    }
  });

  // The runs held at start end once the capture of the check-in at start has logged, in the log
  // they were accepted in; asked for now, before that check-in's capture starts.
  // The first worker takes `startCapture` and clears it, so these runs end once.
  const startLog = loop.log();
  let startCapture = options.endAtStart.length > 0 ? captureEnded(loop.checkInLogged()) : undefined;

  // Ends the Agent, as a failed move aside does, so its next start recovers from the log.
  const endAgent = (what: string, error: unknown): void => {
    ending = true;
    release();
    loop.fail(new Error(`${what}: ${messageOf(error)}`, { cause: error }));
  };

  async function endStartRuns(captured: Promise<void>): Promise<void> {
    await captured;
    // When the log moved aside, or the Agent stops, its next start ends these runs.
    if (signal.aborted || loop.log() !== startLog) {
      return;
    }
    for (const run of options.endAtStart) {
      append(startLog, 'run', { event: 'ended', run });
    }
    loop.reportNow();
  }

  // Works the runs held, one at a time in the order accepted, after the runs held at start end.
  // It clears `working` in the same turn as its last look at `held`, so no push falls between, and
  // when it throws.
  async function work(): Promise<void> {
    const captured = startCapture;
    startCapture = undefined;
    try {
      await updating;
      if (captured !== undefined) {
        try {
          await endStartRuns(captured);
        } catch (error) {
          endAgent('The Agent could not end the runs it held at start', error);
          return;
        }
      }
      for (
        let next = held[0];
        next !== undefined && !signal.aborted && !isEnding();
        next = held[0]
      ) {
        try {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one run at a time.
          await carryOut(next);
        } catch (error) {
          if (!(error instanceof RunStoppedError) && !signal.aborted && !next.dropped) {
            // Any error but a stop leaves the run unended: an entry that cannot be appended,
            // desired state that cannot be kept, or a fault in the runner. The Agent ends, and its
            // next start ends the run.
            endAgent(`The Agent could not go on with run ${next.run}`, error);
            return;
          }
        }
        if (held[0] === next) {
          held.shift();
        }
      }
    } finally {
      working = undefined;
      if (deferred && !ending && !signal.aborted) {
        deferred = false;
        void captureEnded(loop.checkInLogged(true));
      }
    }
  }

  async function scheduled() {
    const { all, apply, checked, checkedAt, packageNeeds, packageSudo } = options.kept;
    if (
      signal.aborted ||
      ending ||
      gate?.held() ||
      !all ||
      !checked ||
      !checkedAt ||
      !packageNeeds ||
      !packageSudo
    ) {
      return;
    }
    if (working) {
      deferred = true;
      return;
    }
    const log = loop.log();
    // Both the check-in and a run accepted meanwhile wait for this same turn.
    // Handle a recording failure here so every waiter sees the Agent stopping.
    const check = async () => {
      try {
        await checkPackages({
          ...options,
          kept: { all, apply, checked, checkedAt, packageNeeds, packageSudo },
          log,
          stopping: () => signal.aborted || ending || log !== loop.log(),
        });
      } catch (error) {
        endAgent('The Agent could not record scheduled package work', error);
      }
    };
    updating = check();
    await updating;
    updating = undefined;
  }

  const kick = (): void => {
    working ??= work();
  };

  // Carries out one run's operations, logging each status, then ends it after a capture.
  async function carryOut(run: HeldRun): Promise<void> {
    // The run is held under the open log: a move aside drops every held run in the same turn.
    const log = loop.log();
    // Whether nothing more of the run may start.
    const stopping = (): boolean => run.dropped || signal.aborted || ending;
    // The operation, by its index in the run, whose gate did not open: it never started, so its
    // result is not logged.
    let gated: number | undefined;
    // The operations, by their index in the run, that went on from their check to their apply.
    const applying = new Set<number>();
    const validated =
      run.sudoPassword === undefined
        ? { executor: discoveryExecutor(options.executor) }
        : await (options.authorize ?? authorizeSudo)(
            options.executor,
            run.sudoPassword,
            run.access.signal,
          );
    delete run.sudoPassword;
    if (stopping()) {
      return;
    }
    if ('reason' in validated) {
      const { reason } = validated;
      const detail =
        reason === 'sudo-password-refused'
          ? 'sudo password refused'
          : 'Could not validate sudo through the password helper. Check sudo, Perl and the account policy.';
      for (const op of run.operations) {
        append(
          log,
          'operation',
          operationPayload({ operation: op.id, reason, run: run.run, status: 'skipped' }, detail),
        );
      }
      loop.reportNow();
    } else {
      // A package change that completes settles the need or hold for sudo recorded for it, when the
      // run came with a password or the Node has full passwordless sudo.
      const needs = options.kept.packageNeeds?.() ?? [];
      const mayElevate =
        validated.executor.sudoAuthorized === true ||
        validated.executor.sudoUnconfirmed === true ||
        (run.operations.some(
          (op) => needs.includes(op.id) || op.id.startsWith(`${packageFormula.name}:apt:`),
        ) &&
          (await checkFullPasswordlessSudo(validated.executor)) === 'allowed');
      const versions = run.operations.some((op) => op.formula === packageFormula.name)
        ? capturedVersions(log.latestObserved().get('packages')?.payload)
        : undefined;
      try {
        await (options.runner ?? runOperations)(
          {
            async afterChange(index) {
              const op = run.operations[index]!;
              if (op.network) {
                await gate!.after(run.run, op.id, run.access.signal);
              }
            },
            backupDir: options.backupDir(),
            async beforeChange(index) {
              const op = run.operations[index]!;
              if (!op.network && options.formulas.get(op.formula)?.changesNetwork?.(op.inputs)) {
                throw new Error(
                  'Missing network checks for this change. Update the Hub and review a new plan.',
                );
              }
              if (op.network) {
                if (!gate) {
                  throw new Error('This Agent cannot verify network changes.');
                }
                await gate.before(run.run, op.id, run.access.signal);
              }
              applying.add(index);
            },
            // The runner redacts the identities it reports, so each is named by its index instead.
            ended: (result, index, kept) => {
              // An operation whose gate did not open never started.
              if (index === gated) {
                throw new RunStoppedError();
              }
              const operation = run.operations[index]!.id;
              // Kept before the status is logged, and kept even for a dropped run: the Node holds it.
              // A store that cannot be written ends the Agent, dropped run or not.
              try {
                const previous =
                  operation === policyId ? appliedPolicy(options.kept.all?.() ?? []) : undefined;
                options.kept.apply(operation, kept, now());
                if (!run.dropped && result.status === 'completed' && previous) {
                  const replacement = appliedPolicy(options.kept.all?.() ?? []);
                  const active = new Set(replacement?.items.map(packageKey));
                  for (const item of previous.items) {
                    if (!active.has(packageKey(item))) {
                      agentActivity(log).observeHold(
                        `${packageFormula.name}:${packageKey(item)}`,
                        null,
                        now(),
                      );
                    }
                  }
                }
                if (run.operations[index]!.formula === packageFormula.name) {
                  if (result.reason === 'needs-sudo') {
                    options.kept.packageSudo?.(operation, true);
                  }
                  if (result.status === 'completed') {
                    if (mayElevate) {
                      options.kept.packageSudo?.(operation, false);
                    }
                    // Only the next live check can confirm that a candidate or range hold ended.
                    if (!run.dropped && (kept.kind === 'retire' || mayElevate)) {
                      agentActivity(log).observeHold(
                        operation,
                        null,
                        now(),
                        kept.kind === 'retire' ? undefined : authorizationHold,
                      );
                    }
                  }
                }
                options.scripts?.ended(run.run, run.operations[index]!, kept);
              } catch (error) {
                endAgent(`The Agent could not keep the desired state of run ${run.run}`, error);
                throw error;
              }
              // A dropped run's log is gone. The rest of a batch already applied is still kept, so
              // this returns rather than ending the run; `starting` lets nothing more start.
              if (run.dropped) {
                return;
              }
              const to =
                kept.kind === 'record' && kept.formula === packageFormula.name
                  ? knownVersions(keptPackage({ ...kept, thing: operation })?.versions)
                  : undefined;
              append(
                log,
                'operation',
                operationPayload(
                  {
                    ...(applying.has(index) && { applyStarted: true }),
                    ...(result.outcomeUnknown && { interrupted: true }),
                    operation,
                    run: run.run,
                    status: result.status,
                    ...(result.reason ? { reason: result.reason } : {}),
                    ...(to && result.status === 'completed' && { to }),
                  },
                  result.detail,
                ),
              );
              loop.reportNow();
            },
            executor: validated.executor,
            formulas: options.formulas,
            previous: new Map(options.kept.all?.().map((row) => [row.thing, row])),
            secrets: [],
            starting: async (_id, _description, index) => {
              if (stopping()) {
                gated = index;
                throw new RunStoppedError();
              }
              if (run.ended) {
                throw new RunEndedError(endedByHubDetail);
              }
              let entry: LogEntry;
              try {
                entry = append(log, 'operation', {
                  operation: run.operations[index]!.id,
                  run: run.run,
                  status: 'working',
                  ...versions?.get(run.operations[index]!.id),
                });
              } catch (error) {
                // The runner would log this throw as the operation's failure, which the log cannot
                // take either, so the Agent ends here and the operation never starts.
                gated = index;
                endAgent(`The Agent could not go on with run ${run.run}`, error);
                throw new RunStoppedError();
              }
              loop.reportNow();
              try {
                await loop.untilHeld(run.log, entry.sequence);
              } catch (error) {
                gated = index;
                throw error;
              }
              if (stopping()) {
                gated = index;
                throw new RunStoppedError();
              }
              // The answer that opened the gate may be the one that ended the run.
              if (run.ended) {
                throw new RunEndedError(endedByHubDetail);
              }
            },
          },
          run.operations,
        );
      } finally {
        run.access.abort();
      }
    }
    if (stopping()) {
      return;
    }
    try {
      await loop.checkInLogged();
    } catch {
      // A capture that threw logged nothing, and the run still ends. A move aside or a
      // stop is caught below.
    }
    // The log moved aside, which drops the run, or the Agent stops: nothing more is logged about it.
    if (stopping()) {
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
      await updating;
      await working;
    },
    network: async (request) => gate?.call(request, held.length === 0) ?? false,
    networkHeld: () => gate?.held() !== undefined,
    networkHold: () => gate?.held(),
    push: (push) => {
      // An Agent that is ending starts and logs nothing more, so it accepts no run.
      if (ending || signal.aborted) {
        return { body: { code: 'agent_ending' }, status: 503 };
      }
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
      if (gate?.held() || held.some((record) => record.operations.some((op) => op.network))) {
        return { body: { code: 'network_held' }, status: 409 };
      }
      if (held.length >= maxHeldRuns) {
        return { body: { code: 'too_many_runs' }, status: 503 };
      }
      // A drift snapshot not yet sent was taken before this run, which may change what it found.
      loop.dropDrift();
      let entry: LogEntry;
      try {
        entry = append(log, 'run', {
          event: 'accepted',
          operations: push.operations.map((operation) => operation.id),
          run: push.run,
        });
      } catch (error) {
        endAgent(`The Agent could not log the push of run ${push.run}`, error);
        return { body: { code: 'agent_ending' }, status: 503 };
      }
      held.push({
        access: new AbortController(),
        dropped: false,
        ended: false,
        log: log.identity.identity,
        operations: push.operations,
        run: push.run,
        sudoPassword: push.sudoPassword,
      });
      loop.reportNow();
      kick();
      return {
        body: { entry: positionOf(log, entry), outcome: 'accepted', run: push.run },
        status: 202,
      };
    },
    scheduled,
    withdraw: (withdrawal) => {
      if (ending) {
        return { body: { code: 'agent_ending' }, status: 503 };
      }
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
      let entry: LogEntry;
      try {
        entry = append(log, 'run', { event: 'withdrawn', run: withdrawal.run });
      } catch (error) {
        endAgent(`The Agent could not log the withdrawal of run ${withdrawal.run}`, error);
        return { body: { code: 'agent_ending' }, status: 503 };
      }
      loop.reportNow();
      return {
        body: { entry: positionOf(log, entry), outcome: 'withdrawn', run: withdrawal.run },
        status: 200,
      };
    },
  };
}
