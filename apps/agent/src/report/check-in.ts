import type { AttemptIdentity } from '@handspike/api/identity.js';
import { maxEntriesPerReport, reportSchema } from '@handspike/api/report.js';
import type { HeldEntry, Report } from '@handspike/api/report.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';

import type { LocalLog } from '../state/log.js';
import { logChanges } from './capture.js';
import type { ReportOutcome } from './hub-client.js';

// The Agent's check-in loop (ADR-0043). It checks in as soon as it starts and then every interval,
// each wait varied by up to a tenth either way. A check-in captures the Node, logs each provider
// whose result changed, and reports; a prompt report reports without capturing. One check-in or
// report runs at a time.
//
// Reporting: the first report after start, and after a report that got no answer, names no
// `after` and carries no entries, and learns where the Hub stands. Each later report sends the
// entries after the last one the Hub holds, at most `maxEntriesPerReport`, and the Agent reports
// again at once until the Hub holds them all. Every answer's last entry is checked against the
// local log: a digest that differs, or a sequence beyond the local log, is a conflict, as is a 409.
// On a conflict the Agent moves its log aside, starts a new one, captures, and reports. On no
// answer it tries again after a wait that doubles from 30 s up to the interval, and the scheduled
// check-ins go on capturing meanwhile, leaving the reports to that retry.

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

/** The first wait after a report that got no answer. Each later one doubles, up to the interval. */
export const firstRetryMs = 30_000;

/** The facts every report names that do not change while the Agent runs. */
export type ReportFacts = Pick<Report, 'formulas' | 'instance' | 'versions'>;

export type CheckInOptions = {
  /** The open log. A conflict closes it, and `log()` then gives the one that replaced it. */
  readonly log: LocalLog;
  /** Moves `log` aside for a conflict and gives the new log, as `moveAsideForConflict` does. */
  readonly moveAside: (log: LocalLog, now: string) => LocalLog;
  readonly capture: (signal: AbortSignal) => Promise<readonly CaptureOutcome[]>;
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
};

// Where the Agent takes the Hub to stand on the open log: unknown after start and after a report
// that got no answer, else the last entry the Hub named, or none.
type HubStand =
  | { readonly kind: 'unknown' }
  | { readonly kind: 'known'; readonly last?: HeldEntry };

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

  const now = (): string => options.clock().toISOString();

  const request = (kind: 'check-in' | 'report'): void => {
    if (signal.aborted) {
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

  // Runs what is wanted, a prompt report before a check-in, until nothing is. It starts after an
  // await, so `request` has set `draining` before it can end, and it clears `draining` in the same
  // turn as its last check of what is wanted, so no request falls between the two.
  async function drain(): Promise<void> {
    await Promise.resolve();
    while (!signal.aborted && (wantReport || wantCheckIn)) {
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

  async function captureIntoLog(): Promise<void> {
    const outcomes = await options.capture(signal);
    signal.throwIfAborted();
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
  // refuses as malformed.
  function buildReport(): Report {
    const { identity } = log;
    const after = stand.kind === 'known' ? stand.last : undefined;
    const entries =
      stand.kind === 'known'
        ? log.readSince(after?.sequence ?? 0, maxEntriesPerReport).map((entry) => ({
            digest: entry.digest,
            kind: entry.kind,
            occurredAt: entry.occurredAt,
            payload: entry.payload,
            sequence: entry.sequence,
          }))
        : [];
    return reportSchema.parse({
      ...options.facts,
      ...(after === undefined ? {} : { after }),
      completedAttempts: [...options.completedAttempts()],
      entries,
      intervalSeconds: options.intervalSeconds,
      log: { createdAt: identity.createdAt, identity: identity.identity, origin: identity.origin },
    });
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
      failures = 0;
      if (outcome.kind === 'recorded' && !forks(outcome.last)) {
        const sent = report.entries.length > 0;
        if (sent && outcome.last?.sequence === report.after?.sequence) {
          noAnswer('the Hub recorded none of the entries sent');
          return;
        }
        stand =
          outcome.last === undefined ? { kind: 'known' } : { kind: 'known', last: outcome.last };
        if (log.lastSequence() <= (outcome.last?.sequence ?? 0)) {
          return;
        }
        continue;
      }
      if (movedAside) {
        noAnswer('the Hub found a conflict on the log the Agent had just started');
        return;
      }
      const forked = log.identity.identity;
      log = options.moveAside(log, now());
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
    idle: async () => {
      await draining;
    },
    log: () => log,
    reportNow: () => {
      request('report');
    },
  };
}
