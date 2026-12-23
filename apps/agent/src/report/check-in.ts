import type { DriftSnapshot } from '@handspike/api/drift.js';
import type { AttemptIdentity, LogIdentity, RunIdentity } from '@handspike/api/identity.js';
import { maxEntriesPerReport, maxReportBytes, reportSchema } from '@handspike/api/report.js';
import type { CaptureScope, HeldEntry, Report, ReportEntry } from '@handspike/api/report.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';

import type { LocalLog } from '../state/log.js';
import { logChanges } from './capture.js';
import type { ReportOutcome } from './hub-client.js';
import type { scriptChecks } from './scripts.js';

// The Agent's check-in loop. It checks in as soon as it starts and then every interval,
// each wait varied by up to a tenth either way. A check-in captures the Node, logs each capture source
// whose result changed, and reports; a prompt report reports without capturing. One check-in or
// report runs at a time. A recorded answer that names a capture scope other than the one held
// asks for one more check-in, which follows the report in progress.
//
// The interval changes while the loop runs: a recorded answer that changes the interval
// the Agent runs at replaces the wait for the next check-in with one of the new interval, counted
// from that answer, and asks for one prompt report, which names it. Every later report names it,
// and it caps the wait before a retry after no answer.
//
// A capture is bounded in time: at the bound its signal aborts, so the capture sources it cuts off end
// `failed`, and a capture still running `captureGraceMs` later is left behind and logs nothing.
//
// Reporting: the first report after start, and after a report that got no answer, names no
// `after` and carries no entries, and learns where the Hub stands. Each later report sends the
// entries after the last one the Hub holds, at most `maxEntriesPerReport` and `maxReportBytes`,
// and the Agent reports again at once until the Hub holds them all. Every answer's last entry is
// checked against the local log: a digest that differs, or a sequence beyond the local log, is a
// conflict, as is a 409. On a conflict the Agent moves its log aside, starts a new one, captures,
// and reports. On no answer it tries again after a wait that doubles from 30 s up to the interval,
// and returns to 30 s only once the Hub holds every entry; the scheduled check-ins go on capturing
// meanwhile, leaving the reports to that retry. A move aside that fails ends the loop: the old log
// is closed by then, so the loop cannot go on, and the Agent exits for its service manager to start
// it again, where `openLocalLog` recovers the half-made move. So does an append to the log that
// fails, in a capture's logging or, through `fail`, in the run queue: what the log holds is then
// the record, and the next start settles from it.
//
// Runs hang on the loop in four places: `untilHeld`, the gate an operation waits at
// until an answer shows the Hub holds its `working` entry; `onEndRuns`, the runs an answer ends;
// `checkInLogged`, the capture a run's end waits for; and `onMovedAside`, which tells the runs to let go when the log moves aside. A
// move aside rejects every wait on the old log before the new log's capture starts.
//
// Drift: after its capture, and only when no run is held, a check-in re-checks
// the desired state the Agent keeps, bounded in time as the capture is. Its snapshot rides the
// reports of that check-in until one carrying it is recorded. A prompt report, a retry after no
// answer, and any report built while a run is held carry none, and a run accepted drops a snapshot
// not yet sent: a snapshot lost costs nothing, since the next check-in takes another.

/** Timers the loop waits on; tests fire their own. `set` returns what cancels the timer. */
export type Timers = { readonly set: (ms: number, run: () => void) => () => void };

/** The platform's timers. */
export const realTimers: Timers = {
  set: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => {
      clearTimeout(timer);
    };
  },
};

/**
 * The first wait after a report that got no answer. Each later one doubles, up to the interval,
 * until the Hub holds every entry.
 */
export const firstRetryMs = 30_000;

/** How long a capture runs before the Agent stops it, unless `captureBoundMs` says otherwise. */
export const defaultCaptureBoundMs = 5 * 60_000;

/**
 * How long past its bound the check-in waits for a capture to return. A capture still running then
 * is stuck outside the executor's reach; the check-in logs nothing from it and goes on to report.
 */
export const captureGraceMs = 10_000;

/** How long a drift pass runs before the Agent abandons it, unless `DriftCheck.boundMs` says otherwise. */
export const defaultDriftBoundMs = defaultCaptureBoundMs;

/** How a check-in re-checks the desired state the Agent keeps. */
export type DriftCheck = {
  /**
   * Re-checks every thing kept and gives the snapshot. Its signal aborts at the bound or when the
   * loop stops, and a pass that sees it aborted records no outcome.
   */
  readonly pass: (signal: AbortSignal) => Promise<DriftSnapshot>;
  /** How many runs the Agent holds. A check-in re-checks only when it holds none. */
  readonly runsHeld: () => number;
  /** A script observation comes from the same checks as the run or drift pass. */
  readonly scripts?: ReturnType<typeof scriptChecks>['capture'];
  /** How long a pass runs before the Agent abandons it; `defaultDriftBoundMs` when absent. */
  readonly boundMs?: number;
};

/** The facts every report names about the Agent and its Node, read as each report is built. */
export type ReportFacts = Pick<
  Report,
  'formulas' | 'instance' | 'networkHold' | 'node' | 'versions'
>;

export type CheckInOptions = {
  /** At start and when the interval fires, before capture. Prompt reports and scope changes do not run it. */
  readonly scheduled?: () => Promise<void> | undefined;
  /** The open log. A conflict closes it, and `log()` then gives the one that replaced it. */
  readonly log: LocalLog;
  /** Moves `log` aside for a conflict and gives the new log, as `moveAsideForConflict` does. */
  readonly moveAside: (log: LocalLog, now: string) => LocalLog;
  /**
   * Captures the Node. Its signal aborts when the loop stops or the capture passes its bound, and
   * each capture source it then cuts off ends `failed`.
   */
  readonly capture: (signal: AbortSignal, refresh: boolean) => Promise<readonly CaptureOutcome[]>;
  /** How long a capture runs before the Agent stops it; `defaultCaptureBoundMs` when absent. */
  readonly captureBoundMs?: number;
  readonly send: (report: Report, signal: AbortSignal) => Promise<ReportOutcome>;
  /**
   * Called with the capture scope a recorded answer names. It holds the scope for every capture
   * from then on and says whether it differs from the one held, in which case the loop checks in
   * again at once so the Hub soon holds state captured with it. Absent, answers are not read for
   * a scope.
   */
  readonly adoptCaptureScope?: (scope: CaptureScope) => boolean;
  /**
   * Called with the check-in interval a recorded answer names, a number of seconds or `null` for
   * none, and gives the interval the Agent runs at from then on, as `CheckInIntervalHolder.adopt`
   * does. Absent, answers are not read for an interval and the loop keeps `intervalSeconds`.
   */
  readonly adoptCheckInInterval?: (interval: number | null) => number;
  /** How a check-in re-checks the desired state the Agent keeps. Absent, no report carries drift. */
  readonly drift?: DriftCheck;
  /** The facts the next report names, read when each report is built. */
  readonly facts: () => ReportFacts;
  /** The completed update attempts, read when each report is built. */
  readonly completedAttempts: () => readonly AttemptIdentity[];
  /** The check-in interval the loop starts at, in whole seconds. */
  readonly intervalSeconds: number;
  readonly clock: () => Date;
  /** A number from 0 up to, not including, 1, as `Math.random` gives. */
  readonly random: () => number;
  readonly timers: Timers;
  /** Says one line on a report that failed or was refused. It never names a credential. */
  readonly warn: (message: string) => void;
  /** Stops the loop: no timer stays set and nothing new starts. */
  readonly signal: AbortSignal;
};

export type CheckInLoop = {
  /** Reports at once without capturing, as after the Agent completes an update attempt. */
  readonly reportNow: () => void;
  /**
   * Resolves once a report's answer shows the Hub holds the entry at `sequence` of the log named
   * `identity`, or one beyond it: the gate before an operation starts. Rejects at once when
   * `identity` is not the open log's, and later when the log is moved aside, the loop ends, or it
   * stops, so nothing waiting on it starts.
   */
  readonly untilHeld: (identity: LogIdentity, sequence: number) => Promise<void>;
  /**
   * Asks for a check-in, and resolves once the capture of a check-in that starts after this call
   * has logged what it found, or logged nothing because it was left behind (a run ends
   * after the Agent captures). A call in the same turn as `startCheckIns` waits on the check-in at
   * start. Rejects when the log is moved aside before that capture starts, or when the capture
   * throws or the loop stops or ends.
   */
  readonly checkInLogged: (scheduled?: boolean) => Promise<void>;
  /**
   * Calls `listener` each time the loop moves its log aside, before the new log's capture, and
   * after every wait on `untilHeld` or `checkInLogged` has been rejected.
   */
  readonly onMovedAside: (listener: () => void) => void;
  /**
   * Calls `listener` with the runs a recorded answer ends, before that answer lets any wait on
   * `untilHeld` go on, so no operation of such a run starts on its word.
   */
  readonly onEndRuns: (listener: (runs: readonly RunIdentity[]) => void) => void;
  /**
   * Drops a drift snapshot not yet recorded, and one a pass in progress would give: the run queue
   * calls it as it accepts a run, which may change what the pass found.
   */
  readonly dropDrift: () => void;
  /** An explicit inventory call needs new package evidence held by the Hub. */
  readonly refreshPackages: () => Promise<boolean>;
  /** Wait for a fresh capture, script checks and acknowledgement of the complete log. */
  readonly refreshState: () => Promise<boolean>;
  /** The open log, which a conflict replaces. */
  readonly log: () => LocalLog;
  /** Resolves when no check-in or report runs or waits to start. */
  readonly idle: () => Promise<void>;
  /**
   * Resolves with the error that ended the loop when moving the log aside for a conflict failed,
   * or when `fail` was called, and never otherwise. The loop then starts nothing more, and the
   * Agent must exit with an error.
   */
  readonly failure: Promise<Error>;
  /**
   * Ends the loop for good after `error`, as a failed move aside does: the Agent could not append
   * to its log or keep its desired state, so it stops and its next start recovers from the durable
   * log. The run queue calls it for every such failure. A second call changes nothing.
   */
  readonly fail: (error: Error) => void;
};

// Where the Agent takes the Hub to stand on the open log: unknown after start and after a report
// that got no answer, else the last entry the Hub named, or none.
type HubStand =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly last?: HeldEntry };

// The bytes of `value` as `JSON.stringify` writes it, as a report's body is sent.
const bodyBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** The check-in loop moved its log aside, so what waited on the old log never goes on. */
export class LogMovedAsideError extends Error {
  constructor(identity: LogIdentity) {
    super(`The Agent moved log ${identity} aside.`);
    this.name = 'LogMovedAsideError';
  }
}

// One wait on the gate: the Hub to hold `sequence` of the log named `identity`.
type HeldWaiter = {
  readonly identity: LogIdentity;
  readonly sequence: number;
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
};

type Settler = { readonly resolve: () => void; readonly reject: (error: unknown) => void };

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** A wait of `ms` varied by up to a tenth either way, by `random` from 0 up to 1. */
export function jittered(ms: number, random: () => number): number {
  return ms * (1 + (random() * 2 - 1) / 10);
}

/** Starts the loop, whose first check-in starts at once. */
export function startCheckIns(options: CheckInOptions): CheckInLoop {
  const { signal, timers } = options;
  // The interval the Agent runs at, which an answer may change.
  let intervalSeconds = options.intervalSeconds;
  const intervalMs = (): number => intervalSeconds * 1000;
  let log = options.log;
  let stand: HubStand = { kind: 'unknown' };
  let failures = 0;
  let scheduled = true;
  let wantCheckIn = false;
  let wantReport = false;
  let cancelCheckIn: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;
  let draining: Promise<void> | undefined;
  // Aborts when the loop ends for good, after a move aside that failed.
  const ended = new AbortController();
  const { promise: failure, resolve: fail } = Promise.withResolvers<Error>();
  // Waits on the gate, and on the capture of a check-in not yet started.
  let heldWaiters: HeldWaiter[] = [];
  const captureWaiters: (Settler & { refresh?: boolean })[] = [];
  const movedAsideListeners: (() => void)[] = [];
  const endRunsListeners: ((runs: readonly RunIdentity[]) => void)[] = [];
  // The snapshot the reports of the check-in in progress carry, until one carrying it is recorded.
  let drift: DriftSnapshot | undefined;
  // Counts the drops, so a pass that a drop overtook gives nothing.
  let driftDrops = 0;
  // A pass still running, abandoned or not, which a later check-in does not run beside.
  let passing: Promise<void> | undefined;

  const now = (): string => options.clock().toISOString();

  const stopped = (): boolean => signal.aborted || ended.signal.aborted;

  // Rejects every wait, as when the log is moved aside or the loop stops.
  const rejectWaits = (error: unknown): void => {
    for (const waiter of heldWaiters.splice(0)) {
      waiter.reject(error);
    }
    for (const waiter of captureWaiters.splice(0)) {
      waiter.reject(error);
    }
  };

  // Resolves each wait on the gate that the Hub's last entry of the open log covers.
  const releaseHeld = (last: HeldEntry | undefined): void => {
    if (last === undefined) {
      return;
    }
    const { identity } = log.identity;
    heldWaiters = heldWaiters.filter((waiter) => {
      if (waiter.identity === identity && waiter.sequence <= last.sequence) {
        waiter.resolve();
        return false;
      }
      return true;
    });
  };

  const request = (kind: 'check-in' | 'report'): void => {
    if (stopped()) {
      return;
    }
    if (kind === 'check-in') {
      wantCheckIn = true;
    } else {
      wantReport = true;
    }
    draining ??= drain();
  };

  const scheduleCheckIn = (): void => {
    cancelCheckIn?.();
    cancelCheckIn = timers.set(jittered(intervalMs(), options.random), () => {
      cancelCheckIn = undefined;
      scheduled = true;
      request('check-in');
    });
  };

  const stopRetry = (): void => {
    cancelRetry?.();
    cancelRetry = undefined;
  };

  // Stops the loop for good after `error`: no timer stays set, and nothing new starts.
  const end = (error: Error): void => {
    ended.abort(error);
    cancelCheckIn?.();
    cancelCheckIn = undefined;
    stopRetry();
    rejectWaits(error);
    fail(error);
  };

  // Runs what is wanted, a prompt report before a check-in, until nothing is. It starts after an
  // await, so `request` has set `draining` before it can end, and it clears `draining` in the same
  // turn as its last check of what is wanted, so no request falls between the two.
  async function drain(): Promise<void> {
    await Promise.resolve();
    while (!signal.aborted && !ended.signal.aborted && (wantReport || wantCheckIn)) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one check-in or report at a time.
        await (wantReport ? takeReport() : takeCheckIn());
      } catch (error) {
        // A failure that ended the loop is the Agent's exit, not a warning.
        if (!stopped()) {
          options.warn(
            `The check-in failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    draining = undefined;
  }

  async function takeReport(): Promise<void> {
    wantReport = false;
    await reportUntilHeld();
  }

  async function takeCheckIn(): Promise<void> {
    wantCheckIn = false;
    if (scheduled) {
      scheduleCheckIn();
      scheduled = false;
      if (options.scheduled) {
        await options.scheduled();
      }
      if (stopped()) {
        return;
      }
    }
    await checkIn();
  }

  // Captures and logs what changed, then settles the waits on a capture that were made before it
  // started: resolved once it has logged, or been left behind, and rejected when it throws.
  async function captureIntoLog(): Promise<void> {
    const waiting = captureWaiters.splice(0);
    try {
      const captured = await captureAndLog(waiting.some((w) => w.refresh));
      for (const waiter of waiting) {
        if (waiter.refresh && !captured) {
          waiter.reject(new Error('The Agent did not capture packages.'));
        } else {
          waiter.resolve();
        }
      }
    } catch (error) {
      for (const waiter of waiting) {
        waiter.reject(error);
      }
      throw error;
    }
  }

  // Captures under a signal that aborts at the bound or when the loop stops, and logs what changed.
  // A capture that has not returned `captureGraceMs` past its bound, or by the time the loop stops,
  // is left behind, and nothing of it is logged.
  async function captureAndLog(refresh: boolean): Promise<boolean> {
    const boundMs = options.captureBoundMs ?? defaultCaptureBoundMs;
    const bound = new AbortController();
    const { promise: leftBehind, resolve: leaveBehind } = Promise.withResolvers<undefined>();
    let cancel = timers.set(boundMs, () => {
      bound.abort(new Error(`The capture passed its bound of ${boundMs / 1000} s.`));
      cancel = timers.set(captureGraceMs, () => {
        leaveBehind(undefined);
      });
    });
    const stop = (): void => {
      leaveBehind(undefined);
    };
    signal.addEventListener('abort', stop, { once: true });
    let outcomes: readonly CaptureOutcome[] | undefined;
    try {
      outcomes = await Promise.race([
        options.capture(AbortSignal.any([signal, bound.signal]), refresh),
        leftBehind,
      ]);
    } finally {
      cancel();
      signal.removeEventListener('abort', stop);
    }
    signal.throwIfAborted();
    if (outcomes === undefined) {
      options.warn(
        `The capture did not return within ${(boundMs + captureGraceMs) / 1000} s, so the Agent logs nothing from it and reports without it.`,
      );
      return false;
    }
    record(outcomes);
    if (options.drift && options.drift.runsHeld() > 0) {
      observeScripts('run');
    }
    return outcomes.some(
      (o) => o.provider === 'packages' && (o.status === 'captured' || o.status === 'absent'),
    );
  }

  function record(outcomes: readonly CaptureOutcome[]) {
    try {
      logChanges({ log, occurredAt: now(), outcomes });
    } catch (error) {
      end(
        new Error(`The Agent could not log what its capture found: ${messageOf(error)}`, {
          cause: error,
        }),
      );
      throw error;
    }
  }

  function observeScripts(phase: 'run' | 'rechecked' | 'incomplete') {
    const scripts = options.drift?.scripts;
    if (!scripts) {
      return;
    }
    let outcome: CaptureOutcome;
    try {
      outcome = scripts(phase);
      // A Node with no script history keeps its files-only log. Once it has
      // reported checks, an empty reading must clear the previous observation.
      if (outcome.status === 'absent' && !log.latestObserved().has(outcome.provider)) {
        return;
      }
    } catch {
      outcome = {
        provider: 'scripts',
        status: 'failed',
        summary: 'The Agent could not read its script checks.',
      };
    }
    record([outcome]);
  }

  // Captures, re-checks for drift, then reports, unless a retry after no answer is waiting, which
  // reports instead, without drift.
  async function checkIn(): Promise<void> {
    await captureIntoLog();
    try {
      const checking = options.drift?.runsHeld() === 0;
      drift = await recheck();
      if (checking && options.drift?.runsHeld() === 0) {
        observeScripts(drift ? 'rechecked' : 'incomplete');
      }
      if (cancelRetry === undefined) {
        wantReport = false;
        await reportUntilHeld();
      }
    } finally {
      drift = undefined;
    }
  }

  // Runs the drift pass when no run is held, under a signal that aborts at the bound or when the
  // loop stops, and gives its snapshot, or nothing when it was skipped, failed, passed its bound, or
  // was overtaken by a run accepted meanwhile.
  async function recheck(): Promise<DriftSnapshot | undefined> {
    const check = options.drift;
    if (check === undefined || check.runsHeld() > 0) {
      return undefined;
    }
    if (passing !== undefined) {
      options.warn(
        'The drift re-check the Agent abandoned before is still running, so this check-in reports no drift.',
      );
      return undefined;
    }
    const drops = driftDrops;
    const boundMs = check.boundMs ?? defaultDriftBoundMs;
    const bound = new AbortController();
    const { promise: overdue, resolve: giveUp } = Promise.withResolvers<'overdue'>();
    const cancel = timers.set(boundMs, () => {
      bound.abort(new Error(`The drift re-check passed its bound of ${boundMs / 1000} s.`));
      giveUp('overdue');
    });
    const stop = (): void => {
      giveUp('overdue');
    };
    signal.addEventListener('abort', stop, { once: true });
    const pass = check.pass(AbortSignal.any([signal, bound.signal]));
    // Only one pass runs at a time, so this one clears `passing` when it settles.
    passing = (async () => {
      try {
        await pass;
      } catch {
        // The check-in that ran it says why, unless it abandoned it.
      } finally {
        passing = undefined;
      }
    })();
    const finished = (async () => ({ snapshot: await pass }))();
    let result: { readonly snapshot: DriftSnapshot } | 'overdue';
    try {
      result = await Promise.race([finished, overdue]);
    } catch (error) {
      options.warn(
        `The drift re-check failed: ${error instanceof Error ? error.message : String(error)}. The report carries no drift.`,
      );
      return undefined;
    } finally {
      cancel();
      signal.removeEventListener('abort', stop);
    }
    signal.throwIfAborted();
    if (result === 'overdue') {
      options.warn(
        `The drift re-check did not finish within ${boundMs / 1000} s, so the Agent abandons it and reports without drift.`,
      );
      return undefined;
    }
    return drops === driftDrops && check.runsHeld() === 0 ? result.snapshot : undefined;
  }

  // The next report, checked against the report schema, so the Agent never sends one the Hub
  // refuses as malformed, and filled with entries up to `maxEntriesPerReport` and up to
  // `maxReportBytes` of body, whichever comes first. It always carries the first entry that waits,
  // which `maxEntryBytes` keeps within the bound.
  function buildReport(): Report {
    const { identity } = log;
    const after = stand.kind === 'known' ? stand.last : undefined;
    if ((options.drift?.runsHeld() ?? 0) > 0) {
      drift = undefined;
    }
    const waiting =
      stand.kind === 'known' ? log.readSince(after?.sequence ?? 0, maxEntriesPerReport) : [];
    const report: Report = {
      ...options.facts(),
      ...(after === undefined ? {} : { after }),
      completedAttempts: [...options.completedAttempts()],
      ...(drift === undefined ? {} : { drift }),
      entries: [],
      intervalSeconds,
      log: { createdAt: identity.createdAt, identity: identity.identity, origin: identity.origin },
    };
    // The body is the report as `JSON.stringify` writes it: each entry adds itself and a comma.
    let bytes = bodyBytes(report) - 1;
    const entries: ReportEntry[] = [];
    for (const { digest, kind, occurredAt, payload, sequence } of waiting) {
      const entry = { digest, kind, occurredAt, payload, sequence };
      bytes += bodyBytes(entry) + 1;
      if (entries.length > 0 && bytes > maxReportBytes) {
        break;
      }
      entries.push(entry);
    }
    return reportSchema.parse({ ...report, entries });
  }

  // Takes the interval an answer names. When the interval the Agent runs at changes, the next
  // check-in waits the new one from now, and a prompt report tells the Hub, so it never counts the
  // Node silent by an interval it no longer runs at. Nothing it captures has changed, so it does
  // not capture.
  const adoptInterval = (interval: number | null): void => {
    const adopted = options.adoptCheckInInterval?.(interval) ?? intervalSeconds;
    if (adopted === intervalSeconds) {
      return;
    }
    intervalSeconds = adopted;
    scheduleCheckIn();
    request('report');
  };

  // Whether the Hub's last entry is not the local log's entry at that sequence.
  const forks = (last: HeldEntry | undefined): boolean =>
    last !== undefined && log.entryAt(last.sequence)?.digest !== last.digest;

  const noAnswer = (reason: string): void => {
    stand = { kind: 'unknown' };
    failures += 1;
    const waitMs = Math.min(firstRetryMs * 2 ** (failures - 1), intervalMs());
    stopRetry();
    cancelRetry = timers.set(waitMs, () => {
      cancelRetry = undefined;
      request('report');
    });
    options.warn(
      `The report to the Hub got no answer: ${reason}. The Agent tries again in ${waitMs / 1000} s.`,
    );
  };

  // Reports until the Hub holds every entry, or a report gets no answer.
  async function reportUntilHeld(): Promise<void> {
    stopRetry();
    let movedAside = false;
    for (;;) {
      const report = buildReport();
      // The snapshot this report carries, which a recorded answer settles.
      const carried = report.drift === undefined ? undefined : drift;
      // oxlint-disable-next-line eslint/no-await-in-loop -- each report follows the last answer.
      const outcome = await options.send(report, signal);
      signal.throwIfAborted();
      if (outcome.kind === 'no-answer') {
        noAnswer(outcome.reason);
        return;
      }
      if (outcome.kind === 'recorded' && !forks(outcome.last)) {
        const sent = report.entries.length > 0;
        if (sent && outcome.last?.sequence === report.after?.sequence) {
          noAnswer('the Hub recorded none of the entries sent');
          return;
        }
        if (carried !== undefined && carried === drift) {
          drift = undefined;
        }
        stand =
          outcome.last === undefined ? { kind: 'known' } : { kind: 'known', last: outcome.last };
        for (const listener of outcome.endRuns === undefined ? [] : endRunsListeners) {
          listener(outcome.endRuns ?? []);
        }
        releaseHeld(outcome.last);
        if (
          outcome.captureScope !== undefined &&
          options.adoptCaptureScope?.(outcome.captureScope)
        ) {
          // After this report ends, by the one-at-a-time rule; a run being worked is not interrupted.
          request('check-in');
        }
        if (outcome.checkInInterval !== undefined) {
          adoptInterval(outcome.checkInInterval);
        }
        if (log.lastSequence() <= (outcome.last?.sequence ?? 0)) {
          // The Hub holds every entry, so the next wait after no answer starts again at 30 s.
          failures = 0;
          return;
        }
        continue;
      }
      if (movedAside) {
        noAnswer('the Hub found a conflict on the log the Agent had just started');
        return;
      }
      const forked = log.identity.identity;
      try {
        log = options.moveAside(log, now());
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        end(
          new Error(`The Agent could not move log ${forked} aside for a conflict: ${detail}`, {
            cause: error,
          }),
        );
        return;
      }
      movedAside = true;
      options.warn(
        `The Hub's log of this Node and the Agent's have forked, so the Agent moved log ${forked} aside and started log ${log.identity.identity}.`,
      );
      stand = { kind: 'known' };
      // Nothing that waited on the old log goes on, and nothing about it enters the new one.
      rejectWaits(new LogMovedAsideError(forked));
      for (const listener of movedAsideListeners) {
        listener();
      }
      // oxlint-disable-next-line eslint/no-await-in-loop -- the new log's capture precedes its report.
      await captureIntoLog();
    }
  }

  signal.addEventListener(
    'abort',
    () => {
      cancelCheckIn?.();
      cancelCheckIn = undefined;
      stopRetry();
      rejectWaits(signal.reason);
    },
    { once: true },
  );
  request('check-in');

  // Both explicit checks request fresh package evidence. Recovery must also
  // wait for drift and script checks and every entry produced during the pass.
  async function refreshAndReport(purpose: 'packages' | 'network') {
    if (stopped()) {
      return false;
    }
    const started = log;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    captureWaiters.push({ refresh: true, reject, resolve });
    request('check-in');
    try {
      await promise;
    } catch {
      return false;
    }
    if (stopped() || started !== log) {
      return false;
    }
    const entry = log.latestObserved().get('packages');
    if (
      !entry ||
      entry.payload === null ||
      typeof entry.payload !== 'object' ||
      !('status' in entry.payload) ||
      entry.payload.status === 'failed'
    ) {
      return false;
    }
    if (cancelRetry) {
      request('report');
    }
    await draining;
    if (log !== started || stopped() || stand.kind !== 'known') {
      return false;
    }
    return purpose === 'network'
      ? stand.last?.sequence === log.lastSequence()
      : (stand.last?.sequence ?? 0) >= entry.sequence;
  }

  return {
    checkInLogged: async (deferred = false) => {
      scheduled ||= deferred;
      if (stopped()) {
        throw stoppedReason();
      }
      const { promise, reject, resolve } = Promise.withResolvers<void>();
      captureWaiters.push({ reject, resolve });
      request('check-in');
      return promise;
    },
    dropDrift: () => {
      driftDrops += 1;
      drift = undefined;
    },
    fail: end,
    failure,
    idle: async () => {
      await draining;
    },
    log: () => log,
    onEndRuns: (listener) => {
      endRunsListeners.push(listener);
    },
    onMovedAside: (listener) => {
      movedAsideListeners.push(listener);
    },
    refreshPackages: async () => refreshAndReport('packages'),
    refreshState: async () => refreshAndReport('network'),
    reportNow: () => {
      request('report');
    },
    untilHeld: async (identity, sequence) => {
      if (stopped()) {
        throw stoppedReason();
      }
      if (identity !== log.identity.identity) {
        throw new LogMovedAsideError(identity);
      }
      const { promise, reject, resolve } = Promise.withResolvers<void>();
      heldWaiters.push({ identity, reject, resolve, sequence });
      releaseHeld(stand.kind === 'known' ? stand.last : undefined);
      return promise;
    },
  };

  // Why the loop is stopped: the error that ended it, or the reason its signal aborted with.
  function stoppedReason(): unknown {
    return ended.signal.aborted ? ended.signal.reason : signal.reason;
  }
}
