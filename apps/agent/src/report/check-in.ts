import type { AttemptIdentity } from '@handspike/api/identity.js';
import { maxEntriesPerReport, maxReportBytes, reportSchema } from '@handspike/api/report.js';
import type { HeldEntry, Report, ReportEntry } from '@handspike/api/report.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';

import type { LocalLog } from '../state/log.js';
import { logChanges } from './capture.js';
import type { ReportOutcome } from './hub-client.js';

// The Agent's check-in loop (ADR-0043). It checks in as soon as it starts and then every interval,
// each wait varied by up to a tenth either way. A check-in captures the Node, logs each provider
// whose result changed, and reports; a prompt report reports without capturing. One check-in or
// report runs at a time.
//
// A capture is bounded in time: at the bound its signal aborts, so the providers it cuts off end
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
// it again, where `openLocalLog` recovers the half-made move.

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

/** The facts every report names that do not change while the Agent runs. */
export type ReportFacts = Pick<Report, 'formulas' | 'instance' | 'versions'>;

export type CheckInOptions = {
  /** The open log. A conflict closes it, and `log()` then gives the one that replaced it. */
  readonly log: LocalLog;
  /** Moves `log` aside for a conflict and gives the new log, as `moveAsideForConflict` does. */
  readonly moveAside: (log: LocalLog, now: string) => LocalLog;
  /**
   * Captures the Node. Its signal aborts when the loop stops or the capture passes its bound, and
   * each provider it then cuts off ends `failed`.
   */
  readonly capture: (signal: AbortSignal) => Promise<readonly CaptureOutcome[]>;
  /** How long a capture runs before the Agent stops it; `defaultCaptureBoundMs` when absent. */
  readonly captureBoundMs?: number;
  readonly send: (report: Report, signal: AbortSignal) => Promise<ReportOutcome>;
  readonly facts: ReportFacts;
  /** The completed update attempts, read when each report is built (ADR-0041). */
  readonly completedAttempts: () => readonly AttemptIdentity[];
  /** The check-in interval, in whole seconds. */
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
  /** The open log, which a conflict replaces. */
  readonly log: () => LocalLog;
  /** Resolves when no check-in or report runs or waits to start. */
  readonly idle: () => Promise<void>;
  /**
   * Resolves with the error that ended the loop when moving the log aside for a conflict failed,
   * and never otherwise. The loop then starts nothing more, and the Agent must exit with an error.
   */
  readonly failure: Promise<Error>;
};

// Where the Agent takes the Hub to stand on the open log: unknown after start and after a report
// that got no answer, else the last entry the Hub named, or none.
type HubStand =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly last?: HeldEntry };

// The bytes of `value` as `JSON.stringify` writes it, as a report's body is sent.
const bodyBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** A wait of `ms` varied by up to a tenth either way, by `random` from 0 up to 1. */
export function jittered(ms: number, random: () => number): number {
  return ms * (1 + (random() * 2 - 1) / 10);
}

/** Starts the loop, whose first check-in starts at once. */
export function startCheckIns(options: CheckInOptions): CheckInLoop {
  const { signal, timers } = options;
  const intervalMs = options.intervalSeconds * 1000;
  let log = options.log;
  let stand: HubStand = { kind: 'unknown' };
  let failures = 0;
  let wantCheckIn = false;
  let wantReport = false;
  let cancelCheckIn: (() => void) | undefined;
  let cancelRetry: (() => void) | undefined;
  let draining: Promise<void> | undefined;
  // Aborts when the loop ends for good, after a move aside that failed.
  const ended = new AbortController();
  const { promise: failure, resolve: fail } = Promise.withResolvers<Error>();

  const now = (): string => options.clock().toISOString();

  const request = (kind: 'check-in' | 'report'): void => {
    if (signal.aborted || ended.signal.aborted) {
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
    cancelCheckIn = timers.set(jittered(intervalMs, options.random), () => {
      cancelCheckIn = undefined;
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
        if (!signal.aborted) {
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
    scheduleCheckIn();
    await checkIn();
  }

  // Captures under a signal that aborts at the bound or when the loop stops, and logs what changed.
  // A capture that has not returned `captureGraceMs` past its bound, or by the time the loop stops,
  // is left behind, and nothing of it is logged.
  async function captureIntoLog(): Promise<void> {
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
        options.capture(AbortSignal.any([signal, bound.signal])),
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
      return;
    }
    logChanges({ log, occurredAt: now(), outcomes });
  }

  // Captures, then reports, unless a retry after no answer is waiting, which reports instead.
  async function checkIn(): Promise<void> {
    await captureIntoLog();
    if (cancelRetry === undefined) {
      wantReport = false;
      await reportUntilHeld();
    }
  }

  // The next report, checked against the report schema, so the Agent never sends one the Hub
  // refuses as malformed, and filled with entries up to `maxEntriesPerReport` and up to
  // `maxReportBytes` of body, whichever comes first. It always carries the first entry that waits,
  // which `maxEntryBytes` keeps within the bound.
  function buildReport(): Report {
    const { identity } = log;
    const after = stand.kind === 'known' ? stand.last : undefined;
    const waiting =
      stand.kind === 'known' ? log.readSince(after?.sequence ?? 0, maxEntriesPerReport) : [];
    const report: Report = {
      ...options.facts,
      ...(after === undefined ? {} : { after }),
      completedAttempts: [...options.completedAttempts()],
      entries: [],
      intervalSeconds: options.intervalSeconds,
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

  // Whether the Hub's last entry is not the local log's entry at that sequence.
  const forks = (last: HeldEntry | undefined): boolean =>
    last !== undefined && log.entryAt(last.sequence)?.digest !== last.digest;

  const noAnswer = (reason: string): void => {
    stand = { kind: 'unknown' };
    failures += 1;
    const waitMs = Math.min(firstRetryMs * 2 ** (failures - 1), intervalMs);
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
        stand =
          outcome.last === undefined ? { kind: 'known' } : { kind: 'known', last: outcome.last };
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
    },
    { once: true },
  );
  request('check-in');

  return {
    failure,
    idle: async () => {
      await draining;
    },
    log: () => log,
    reportNow: () => {
      request('report');
    },
  };
}
