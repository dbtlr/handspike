import type { DriftSnapshot } from '@handspike/api/drift.js';
import { newAttemptIdentity, newInstanceIdentity } from '@handspike/api/identity.js';
import { maxEntriesPerReport, maxReportBytes, reportSchema } from '@handspike/api/report.js';
import type { CaptureScope, Report, ReportEntry } from '@handspike/api/report.js';
import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import {
  holdCheckInInterval,
  readCheckInInterval,
  writeCheckInInterval,
} from '../state/check-in-interval.js';
import type { AgentStatePaths } from '../state/folder.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { captureGraceMs, LogMovedAsideError, startCheckIns } from './check-in.js';
import type { CheckInLoop, CheckInOptions, Timers } from './check-in.js';
import type { ReportOutcome } from './hub-client.js';

const platform = process.platform;
const intervalSeconds = 300;
const interval = intervalSeconds * 1000;
const instance = newInstanceIdentity();
const attempt = newAttemptIdentity();

let paths: AgentStatePaths;
let loop: CheckInLoop | undefined;
let controller: AbortController;

beforeEach(() => {
  paths = makeScratchState(process.getuid?.() ?? 0, platform);
  controller = new AbortController();
});

afterEach(async () => {
  controller.abort();
  await loop?.idle();
  loop?.log().close();
  loop = undefined;
});

// Timers the test fires by hand. Each records its wait, and whether it was cancelled.
function fakeTimers() {
  const pending: { ms: number; run: () => void; cancelled: boolean }[] = [];
  const timers: Timers = {
    set: (ms, run) => {
      const timer = { cancelled: false, ms, run };
      pending.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  // Fires the earliest live timer whose wait passes `matches`.
  const fire = (matches: (ms: number) => boolean): number => {
    const timer = pending.find((each) => !each.cancelled && matches(each.ms));
    if (timer === undefined) {
      throw new Error('No such timer is pending.');
    }
    timer.cancelled = true;
    timer.run();
    return timer.ms;
  };
  const live = () => pending.filter((each) => !each.cancelled).map((each) => each.ms);
  return { fire, live, pending, timers };
}

// A Hub that keeps what it is sent as ADR-0043 says, unless the test scripts the next answers.
function fakeHub() {
  const held = new Map<string, ReportEntry[]>();
  const reports: Report[] = [];
  const scripted: ReportOutcome[] = [];
  const send = async (report: Report): Promise<ReportOutcome> => {
    reportSchema.parse(report);
    reports.push(report);
    const next = scripted.shift();
    if (next !== undefined) {
      return next;
    }
    const kept = held.get(report.log.identity) ?? [];
    held.set(report.log.identity, kept);
    for (const entry of report.entries) {
      if (entry.sequence === kept.length + 1) {
        kept.push(entry);
      }
    }
    const last = kept.at(-1);
    return last === undefined
      ? { kind: 'recorded' }
      : { kind: 'recorded', last: { digest: last.digest, sequence: last.sequence } };
  };
  return { held, reports, scripted, send };
}

// A capture of `count` providers, each at `version`.
const outcomesOf = (count: number, version = 1): CaptureOutcome[] =>
  Array.from({ length: count }, (_unused, index) => ({
    data: { version },
    provider: `provider-${index + 1}`,
    status: 'captured',
    summary: `version ${version}`,
  }));

type Send = (report: Report) => Promise<ReportOutcome>;

function start({
  outcomes = () => outcomesOf(3),
  capture = async () => outcomes(),
  random = () => 0.75,
  wrap = (send) => send,
  adoptCaptureScope,
  adoptCheckInInterval,
  startSeconds = intervalSeconds,
  drift,
  moveAside = (old, now) => moveAsideForConflict(old, { now, paths, platform }),
  log = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform }),
}: {
  readonly log?: LocalLog;
  readonly adoptCheckInInterval?: (interval: number | null) => number;
  readonly startSeconds?: number;
  readonly drift?: CheckInOptions['drift'];
  readonly moveAside?: (old: LocalLog, now: string) => LocalLog;
  readonly outcomes?: () => CaptureOutcome[];
  readonly capture?: (signal: AbortSignal) => Promise<readonly CaptureOutcome[]>;
  readonly random?: () => number;
  readonly wrap?: (send: Send) => Send;
  readonly adoptCaptureScope?: (scope: CaptureScope) => boolean;
} = {}) {
  const hub = fakeHub();
  const clock = fakeTimers();
  const warnings: string[] = [];
  let captures = 0;
  let time = Date.parse('2026-12-01T00:00:00.000Z');
  loop = startCheckIns({
    capture: async (signal) => {
      captures += 1;
      return capture(signal);
    },
    ...(adoptCaptureScope === undefined ? {} : { adoptCaptureScope }),
    ...(adoptCheckInInterval === undefined ? {} : { adoptCheckInInterval }),
    ...(drift === undefined ? {} : { drift }),
    captureBoundMs,
    clock: () => {
      time += 1000;
      return new Date(time);
    },
    completedAttempts: () => [attempt],
    facts: () => ({
      formulas: [{ name: 'brew-formula', version: 1 }],
      instance,
      versions: { agent: '0.4.0' },
    }),
    intervalSeconds: startSeconds,
    log,
    moveAside,
    random,
    send: wrap(hub.send),
    signal: controller.signal,
    timers: clock.timers,
    warn: (message) => warnings.push(message),
  });
  return { captures: () => captures, clock, hub, loop, warnings };
}

// The check-in timer waits the interval give or take a tenth; a retry waits a whole number of
// seconds no longer than the interval. The default random of 0.75 puts check-ins at 1.05 intervals.
const isCheckIn = (ms: number): boolean => ms === interval * 1.05;
const isRetry = (ms: number): boolean =>
  !isCheckIn(ms) && ms !== captureBoundMs && ms !== driftBoundMs;

// The bound on a capture in these tests, and the timers that pass it and the grace after it.
const captureBoundMs = 100_000;
const isCaptureBound = (ms: number): boolean => ms === captureBoundMs;
const isCaptureGrace = (ms: number): boolean => ms === captureGraceMs;

test('the first report after start names no after and carries no entries, then the entries follow', async () => {
  const { captures, hub, loop: running } = start();
  await running.idle();
  expect(captures()).toBe(1);
  const [first, second] = hub.reports;
  expect(first).toMatchObject({ completedAttempts: [attempt], entries: [], intervalSeconds });
  expect(first?.after).toBeUndefined();
  expect(first?.log).toEqual({
    createdAt: '2026-12-01T00:00:00.000Z',
    identity: running.log().identity.identity,
    origin: { kind: 'first-start' },
  });
  expect(first).toMatchObject({
    formulas: [{ name: 'brew-formula', version: 1 }],
    instance,
    versions: { agent: '0.4.0' },
  });
  expect(second?.after).toBeUndefined();
  expect(second?.entries.map((entry) => entry.sequence)).toEqual([1, 2, 3]);
  expect(hub.reports).toHaveLength(2);
});

test('a scheduled check-in captures, logs what changed, and sends only what follows the Hub', async () => {
  let version = 1;
  const { clock, hub, loop: running } = start({ outcomes: () => outcomesOf(3, version) });
  await running.idle();
  version = 2;
  clock.fire(isCheckIn);
  await running.idle();
  const last = hub.reports.at(-1);
  expect(last?.after?.sequence).toBe(3);
  expect(last?.entries.map((entry) => entry.sequence)).toEqual([4, 5, 6]);
  clock.fire(isCheckIn);
  await running.idle();
  expect(hub.reports.at(-1)?.entries).toEqual([]);
  expect(hub.reports.at(-1)?.after?.sequence).toBe(6);
});

test('after failed reports, the Agent replays every entry in order, at most 32 to a report', async () => {
  let version = 1;
  const {
    clock,
    hub,
    loop: running,
    warnings,
  } = start({
    outcomes: () => outcomesOf(30, version),
  });
  hub.scripted.push(
    { kind: 'no-answer', reason: 'the Hub answered HTTP 503' },
    { kind: 'no-answer', reason: 'the Hub answered HTTP 503' },
  );
  await running.idle();
  // The check-in's report got no answer; a scheduled check-in during the backoff captures only.
  version = 2;
  clock.fire(isCheckIn);
  await running.idle();
  clock.fire(isRetry);
  await running.idle();
  expect(warnings.filter((each) => each.includes('HTTP 503'))).toHaveLength(2);
  expect(running.log().lastSequence()).toBe(60);
  // The next retry is answered: an empty report first, then the whole log in batches.
  const before = hub.reports.length;
  clock.fire(isRetry);
  await running.idle();
  const replay = hub.reports.slice(before);
  expect(replay[0]?.after).toBeUndefined();
  expect(replay[0]?.entries).toEqual([]);
  expect(replay.map((report) => report.entries.length)).toEqual([0, 32, 28]);
  expect(replay.flatMap((report) => report.entries).map((entry) => entry.sequence)).toEqual(
    Array.from({ length: 60 }, (_unused, index) => index + 1),
  );
  expect(hub.held.get(running.log().identity.identity)).toEqual(running.log().readSince(0, 100));
  expect(replay.every((report) => report.entries.length <= maxEntriesPerReport)).toBe(true);
});

test.each([
  ['names a digest that differs', { digest: 'f'.repeat(64), sequence: 2 }],
  ['names a sequence beyond the local log', { digest: 'f'.repeat(64), sequence: 4 }],
] as const)(
  'an answer that %s moves the log aside as a conflict, captures, and reports the new log',
  async (_name, last) => {
    const { captures, hub, loop: running, warnings } = start();
    const old = running.log().identity.identity;
    hub.scripted.push({ kind: 'recorded' }, { kind: 'recorded', last });
    await running.idle();
    const fresh = running.log().identity;
    expect(fresh.identity).not.toBe(old);
    expect(fresh.origin).toEqual({ kind: 'moved-aside-conflict', movedAside: expect.any(String) });
    expect(captures()).toBe(2);
    expect(running.log().lastSequence()).toBe(3);
    const report = hub.reports.at(-1);
    expect(report?.log.identity).toBe(fresh.identity);
    expect(report?.log.origin.kind).toBe('moved-aside-conflict');
    expect(report?.entries.map((entry) => entry.sequence)).toEqual([1, 2, 3]);
    expect(hub.held.get(fresh.identity)).toHaveLength(3);
    // The warning names both logs, so the Agent's output alone says which log is current.
    expect(warnings).toEqual([
      `The Hub's log of this Node and the Agent's have forked, so the Agent moved log ${old} aside and started log ${fresh.identity}.`,
    ]);
  },
);

test('a 409 conflict moves the log aside, captures, and reports the new log', async () => {
  const { captures, hub, loop: running } = start();
  const old = running.log().identity.identity;
  hub.scripted.push({ kind: 'recorded' }, { kind: 'conflict' });
  await running.idle();
  expect(running.log().identity.identity).not.toBe(old);
  expect(running.log().identity.origin.kind).toBe('moved-aside-conflict');
  expect(captures()).toBe(2);
  expect(hub.reports.at(-1)?.log.identity).toBe(running.log().identity.identity);
  expect(hub.held.get(running.log().identity.identity)).toHaveLength(3);
});

test('an answer naming the Agent own last entry is no conflict', async () => {
  const { hub, loop: running } = start();
  await running.idle();
  const identity = running.log().identity.identity;
  const entry = running.log().entryAt(3);
  hub.scripted.push({ kind: 'recorded', last: { digest: entry?.digest ?? '', sequence: 3 } });
  running.reportNow();
  await running.idle();
  expect(running.log().identity.identity).toBe(identity);
});

test('a second conflict in one go is taken as no answer, so the Agent does not churn logs', async () => {
  const { hub, loop: running, warnings } = start();
  hub.scripted.push({ kind: 'recorded' }, { kind: 'conflict' }, { kind: 'conflict' });
  await running.idle();
  expect(running.log().identity.origin.kind).toBe('moved-aside-conflict');
  expect(warnings.at(-1)).toMatch(/no answer/u);
});

test('a move aside that fails ends the loop with its error, and nothing more starts', async () => {
  const {
    captures,
    clock,
    hub,
    loop: running,
  } = start({
    moveAside: (old) => {
      old.close();
      throw new Error('disk full');
    },
  });
  hub.scripted.push({ kind: 'recorded' }, { kind: 'conflict' });
  const failure = await running.failure;
  expect(failure.message).toMatch(/could not move log .* aside .*disk full/u);
  await running.idle();
  expect(clock.live()).toEqual([]);
  const sent = hub.reports.length;
  running.reportNow();
  for (const timer of clock.pending) {
    timer.run();
  }
  await running.idle();
  expect(hub.reports).toHaveLength(sent);
  expect(captures()).toBe(1);
});

test('a capture whose result cannot be logged ends the loop with the error, and nothing more starts', async () => {
  const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const {
    captures,
    clock,
    hub,
    loop: running,
    warnings,
  } = start({
    log: {
      ...opened,
      append: () => {
        throw new Error('the disk is full');
      },
    },
  });
  const failure = await running.failure;
  expect(failure.message).toMatch(/could not log .*the disk is full/u);
  await running.idle();
  // It is the Agent's exit, not one more warning.
  expect(warnings).toEqual([]);
  expect(clock.live()).toEqual([]);
  running.reportNow();
  await running.idle();
  expect(hub.reports).toHaveLength(0);
  expect(captures()).toBe(1);
});

test('fail ends the loop with the error it is given, and a second call changes nothing', async () => {
  const { clock, loop: running } = start();
  await running.idle();
  running.fail(new Error('first'));
  running.fail(new Error('second'));
  expect((await running.failure).message).toBe('first');
  expect(clock.live()).toEqual([]);
});

test('after a report that got no answer, the next report names no after and carries no entries', async () => {
  let version = 1;
  const { clock, hub, loop: running } = start({ outcomes: () => outcomesOf(3, version) });
  await running.idle();
  version = 2;
  hub.scripted.push({ kind: 'no-answer', reason: 'the Hub answered HTTP 503' });
  clock.fire(isCheckIn);
  await running.idle();
  expect(hub.reports.at(-1)?.after?.sequence).toBe(3);
  const before = hub.reports.length;
  clock.fire(isRetry);
  await running.idle();
  const [probe, replay] = hub.reports.slice(before);
  expect(probe?.after).toBeUndefined();
  expect(probe?.entries).toEqual([]);
  expect(replay?.after?.sequence).toBe(3);
  expect(replay?.entries.map((entry) => entry.sequence)).toEqual([4, 5, 6]);
});

test('a prompt report the Hub answers while a retry waits cancels that retry', async () => {
  const { clock, hub, loop: running } = start();
  hub.scripted.push({ kind: 'no-answer', reason: 'the Hub answered HTTP 503' });
  await running.idle();
  expect(clock.live().filter(isRetry)).toEqual([30_000]);
  running.reportNow();
  await running.idle();
  expect(hub.held.get(running.log().identity.identity)).toHaveLength(3);
  expect(clock.live().filter(isRetry)).toEqual([]);
});

test('a prompt report while a retry waits replaces it, without capturing, even when it gets no answer', async () => {
  const { captures, clock, hub, loop: running } = start();
  hub.scripted.push(
    { kind: 'no-answer', reason: 'the Agent could not reach the Hub' },
    { kind: 'no-answer', reason: 'the Agent could not reach the Hub' },
  );
  await running.idle();
  expect(clock.live().filter(isRetry)).toEqual([30_000]);
  const before = hub.reports.length;
  running.reportNow();
  await running.idle();
  expect(captures()).toBe(1);
  expect(hub.reports.length).toBe(before + 1);
  // The waiting retry is gone; the report that got no answer set the one retry that waits now.
  expect(clock.live().filter(isRetry)).toEqual([60_000]);
});

test('an answer that holds none of the entries sent is no answer, and the Agent waits to retry', async () => {
  let sends = 0;
  const {
    clock,
    hub,
    loop: running,
    warnings,
  } = start({
    wrap: (send) => async (report) => {
      sends += 1;
      if (sends > 10) {
        // A loop that resends without waiting would never end; stop it here so the test fails.
        controller.abort();
      }
      // The Hub answers every report, but records none of its entries.
      if (report.entries.length === 0) {
        return send(report);
      }
      return report.after === undefined
        ? { kind: 'recorded' }
        : { kind: 'recorded', last: report.after };
    },
  });
  await running.idle();
  expect(sends).toBe(2);
  expect(hub.reports).toHaveLength(1);
  expect(warnings.at(-1)).toMatch(/recorded none of the entries sent/u);
  expect(clock.live().filter(isRetry)).toEqual([30_000]);
});

test('the retry after no answer waits 30 s, doubling each time, up to the interval', async () => {
  const { clock, hub, loop: running } = start();
  for (let count = 0; count < 8; count += 1) {
    hub.scripted.push({ kind: 'no-answer', reason: 'the Agent could not reach the Hub' });
  }
  await running.idle();
  const waits: number[] = [];
  for (let count = 0; count < 6; count += 1) {
    waits.push(clock.fire(isRetry));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each retry follows the last.
    await running.idle();
  }
  expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000]);
});

test('the backoff keeps doubling while each probe is answered and each report of entries is not', async () => {
  const { clock, hub, loop: running } = start();
  for (let count = 0; count < 6; count += 1) {
    hub.scripted.push(
      { kind: 'recorded' },
      { kind: 'no-answer', reason: 'the Hub answered HTTP 413' },
    );
  }
  await running.idle();
  const waits: number[] = [];
  for (let count = 0; count < 5; count += 1) {
    waits.push(clock.fire(isRetry));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each retry follows the last.
    await running.idle();
  }
  expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 300_000]);
});

test('an answer resets the backoff to 30 s', async () => {
  const { clock, hub, loop: running } = start();
  hub.scripted.push({ kind: 'no-answer', reason: 'x' }, { kind: 'no-answer', reason: 'x' });
  await running.idle();
  expect(clock.fire(isRetry)).toBe(30_000);
  await running.idle();
  expect(clock.fire(isRetry)).toBe(60_000);
  await running.idle();
  hub.scripted.push({ kind: 'no-answer', reason: 'x' });
  running.reportNow();
  await running.idle();
  expect(clock.live().filter(isRetry)).toEqual([30_000]);
});

test.each([
  [0, interval * 0.9],
  [0.5, interval],
  [0.999_999, interval * 1.099_999_8],
])(
  'with random %d each wait between check-ins is the interval varied by up to a tenth',
  async (value, wait) => {
    const { clock, loop: running } = start({ random: () => value });
    await running.idle();
    const [scheduled] = clock.live();
    expect(scheduled).toBeCloseTo(wait, 0);
    expect(scheduled).toBeGreaterThanOrEqual(interval * 0.9);
    expect(scheduled).toBeLessThanOrEqual(interval * 1.1);
  },
);

test('a prompt report reports without capturing', async () => {
  const { captures, hub, loop: running } = start();
  await running.idle();
  const before = hub.reports.length;
  running.reportNow();
  await running.idle();
  expect(captures()).toBe(1);
  expect(hub.reports).toHaveLength(before + 1);
  expect(hub.reports.at(-1)?.completedAttempts).toEqual([attempt]);
});

test('one check-in or report runs at a time', async () => {
  let inFlight = 0;
  let most = 0;
  const { promise: gate, resolve: release } = Promise.withResolvers<void>();
  const {
    clock,
    hub,
    loop: running,
  } = start({
    wrap: (send) => async (report) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await gate;
      inFlight -= 1;
      return send(report);
    },
  });
  // The check-in at start is held in its first report; meanwhile more is asked for.
  await expect.poll(() => inFlight).toBe(1);
  running.reportNow();
  running.reportNow();
  clock.fire(isCheckIn);
  release();
  await running.idle();
  expect(most).toBe(1);
  expect(hub.reports.length).toBeGreaterThan(2);
});

test('a capture past its bound is stopped, and the providers it cut off are logged and reported', async () => {
  const stopped: CaptureOutcome[] = [{ provider: 'git', status: 'failed', summary: 'stopped' }];
  const {
    clock,
    hub,
    loop: running,
  } = start({
    capture: async (signal) => {
      const { promise, resolve } = Promise.withResolvers<readonly CaptureOutcome[]>();
      signal.addEventListener('abort', () => resolve(stopped), { once: true });
      return promise;
    },
  });
  await expect.poll(() => clock.live().some(isCaptureBound)).toBe(true);
  clock.fire(isCaptureBound);
  await running.idle();
  expect(hub.reports.at(-1)?.entries.map((entry) => entry.payload)).toEqual(stopped);
});

test('a capture that never returns does not stop the reports, prompt or scheduled', async () => {
  const {
    captures,
    clock,
    hub,
    loop: running,
    warnings,
  } = start({
    capture: async () => Promise.withResolvers<never>().promise,
  });
  await expect.poll(() => clock.live().some(isCaptureBound)).toBe(true);
  running.reportNow();
  clock.fire(isCaptureBound);
  clock.fire(isCaptureGrace);
  await running.idle();
  // The check-in's report, which carries the prompt one asked for during its capture.
  expect(hub.reports).toHaveLength(1);
  expect(running.log().lastSequence()).toBe(0);
  expect(warnings).toEqual([expect.stringMatching(/capture did not return/u)]);

  running.reportNow();
  await running.idle();
  expect(hub.reports).toHaveLength(2);

  clock.fire(isCheckIn);
  await expect.poll(() => captures()).toBe(2);
  clock.fire(isCaptureBound);
  clock.fire(isCaptureGrace);
  await running.idle();
  expect(hub.reports).toHaveLength(3);
});

test('stopping the loop does not wait for a capture that never returns', async () => {
  const { clock, loop: running } = start({
    capture: async () => Promise.withResolvers<never>().promise,
  });
  await expect.poll(() => clock.live().some(isCaptureBound)).toBe(true);
  controller.abort();
  await running.idle();
  expect(clock.live()).toEqual([]);
});

test('abort stops the loop: no timer stays pending, and nothing more is sent', async () => {
  const { clock, hub, loop: running } = start();
  await running.idle();
  const sent = hub.reports.length;
  controller.abort();
  await running.idle();
  expect(clock.live()).toEqual([]);
  running.reportNow();
  for (const timer of clock.pending) {
    timer.run();
  }
  await running.idle();
  expect(hub.reports).toHaveLength(sent);
});

// The bodies, as sent, of the reports carrying entries when the loop starts over a log `fill`
// writes, on its own state folder, with a Hub that keeps what it is sent. The loop stops after
// `maxSends` reports, so a loop that never delivers an entry ends.
async function bodiesOver(fill: (log: LocalLog) => void, maxSends = 10): Promise<string[]> {
  const own = makeScratchState(process.getuid?.() ?? 0, platform);
  const stop = new AbortController();
  const hub = fakeHub();
  const log = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths: own, platform });
  fill(log);
  const running = startCheckIns({
    capture: async () => [],
    clock: () => new Date('2026-12-01T00:00:02.000Z'),
    completedAttempts: () => [],
    facts: () => ({ formulas: [], instance, versions: { agent: '0.4.0' } }),
    intervalSeconds,
    log,
    moveAside: (old, now) => moveAsideForConflict(old, { now, paths: own, platform }),
    random: () => 0.5,
    send: async (report) => {
      if (hub.reports.length + 1 >= maxSends) {
        stop.abort();
      }
      return hub.send(report);
    },
    signal: stop.signal,
    timers: fakeTimers().timers,
    warn: () => {},
  });
  await running.idle();
  stop.abort();
  running.log().close();
  return hub.reports
    .filter((report) => report.entries.length > 0)
    .map((report) => JSON.stringify(report));
}

// Three observed entries: two of `size` characters of `char`, then one padded by `pad` of them.
const threeEntries =
  (pad: number, char = 'x', size = 1_400_000) =>
  (log: LocalLog): void => {
    const at = '2026-12-01T00:00:01.000Z';
    for (const [provider, length] of [
      ['a', size],
      ['b', size],
      ['c', pad],
    ] as const) {
      log.append({
        kind: 'observed',
        occurredAt: at,
        payload: { p: char.repeat(length), provider, status: 'absent' },
      });
    }
  };

const entryCounts = (bodies: readonly string[]): number[] =>
  bodies.map((body) => (JSON.parse(body) as Report).entries.length);

test('a report body of exactly maxReportBytes carries every entry, and one byte more splits it', async () => {
  const small = await bodiesOver(threeEntries(10));
  expect(entryCounts(small)).toEqual([3]);
  const pad = 10 + maxReportBytes - Buffer.byteLength(small[0] ?? '');
  const exact = await bodiesOver(threeEntries(pad));
  expect(exact.map((body) => Buffer.byteLength(body))).toEqual([maxReportBytes]);
  expect(entryCounts(exact)).toEqual([3]);
  const over = await bodiesOver(threeEntries(pad + 1));
  expect(entryCounts(over)).toEqual([2, 1]);
  for (const body of over) {
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(maxReportBytes);
  }
});

test('a report body is counted in bytes, not characters', async () => {
  // Each é is two bytes, so the first two entries are 2.8 MB each and cannot share a report.
  const bodies = await bodiesOver(threeEntries(10, 'é'));
  expect(entryCounts(bodies)).toEqual([1, 2]);
  for (const body of bodies) {
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(maxReportBytes);
  }
});

test('the first entry that waits is always sent, even one alone past the bound', async () => {
  const bodies = await bodiesOver((log) => {
    log.append({
      kind: 'observed',
      occurredAt: '2026-12-01T00:00:01.000Z',
      payload: { p: 'x'.repeat(maxReportBytes), provider: 'a', status: 'absent' },
    });
  });
  expect(entryCounts(bodies)).toEqual([1]);
});

// Whether `promise` has settled, and how, after the microtasks queued so far run.
async function settled(promise: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  const outcome = async () => {
    try {
      await promise;
      return 'resolved' as const;
    } catch {
      return 'rejected' as const;
    }
  };
  return Promise.race([outcome(), afterATick()]);
}

// Resolves `pending` once the microtasks queued so far have run.
async function afterATick(): Promise<'pending'> {
  await Bun.sleep(0);
  return 'pending';
}

const working = { kind: 'run' as const, occurredAt: '2026-12-01T00:00:00.000Z' };

test('untilHeld resolves only once an answer shows the Hub holds that sequence', async () => {
  const { hub, loop: running } = start();
  await running.idle();
  const log = running.log();
  const entry = log.append({
    ...working,
    payload: { event: 'withdrawn', run: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d' },
  });
  hub.scripted.push({ kind: 'no-answer', reason: 'the Hub answered HTTP 503' });
  const gate = running.untilHeld(log.identity.identity, entry.sequence);
  running.reportNow();
  await running.idle();
  expect(await settled(gate)).toBe('pending');
  running.reportNow();
  await running.idle();
  expect(await settled(gate)).toBe('resolved');
  // A wait on a sequence the Hub already holds resolves at once.
  expect(await settled(running.untilHeld(log.identity.identity, entry.sequence))).toBe('resolved');
});

test('untilHeld on a log that is not the open one rejects at once', async () => {
  const { loop: running } = start();
  await running.idle();
  await expect(
    running.untilHeld('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d' as never, 1),
  ).rejects.toBeInstanceOf(LogMovedAsideError);
});

test('a move aside rejects every wait and tells each listener, before the new log captures', async () => {
  const { captures, hub, loop: running } = start();
  await running.idle();
  const old = running.log().identity.identity;
  const entry = running.log().append({
    ...working,
    payload: { event: 'withdrawn', run: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d' },
  });
  const heard: number[] = [];
  running.onMovedAside(() => heard.push(captures()));
  hub.scripted.push({ kind: 'no-answer', reason: 'x' });
  const gate = running.untilHeld(old, entry.sequence);
  running.reportNow();
  await running.idle();
  // A check-in is asked for, but the conflict comes first, in the prompt report before it.
  hub.scripted.push({ kind: 'conflict' });
  running.reportNow();
  const capture = running.checkInLogged();
  await expect(gate).rejects.toBeInstanceOf(LogMovedAsideError);
  await expect(capture).rejects.toBeInstanceOf(LogMovedAsideError);
  await running.idle();
  expect(running.log().identity.identity).not.toBe(old);
  expect(heard).toEqual([1]);
});

test('checkInLogged waits for a capture that starts after it, and that capture has logged', async () => {
  const held = Promise.withResolvers<void>();
  let version = 1;
  const { captures, loop: running } = start({
    capture: async () => {
      // The capture at start is held until released; later ones return at once.
      if (version === 1) {
        await held.promise;
      }
      return outcomesOf(1, version);
    },
  });
  await expect.poll(() => captures()).toBe(1);
  const waited = running.checkInLogged();
  version = 2;
  held.resolve();
  // The capture running when it was asked does not count.
  await expect.poll(() => running.log().lastSequence()).toBeGreaterThanOrEqual(1);
  await running.idle();
  expect(await settled(waited)).toBe('resolved');
  expect(captures()).toBe(2);
  expect(running.log().latestObserved().get('provider-1')?.payload).toMatchObject({
    data: { version: 2 },
  });
});

test('a call to checkInLogged in the same turn as the start waits on the check-in at start', async () => {
  const { captures, loop: running } = start();
  const waited = running.checkInLogged();
  await waited;
  expect(captures()).toBe(1);
  expect(running.log().lastSequence()).toBe(3);
  await running.idle();
  expect(captures()).toBe(1);
});

test('stopping the loop rejects every wait, and a wait asked for after it', async () => {
  const { hub, loop: running } = start();
  await running.idle();
  const entry = running.log().append({
    ...working,
    payload: { event: 'withdrawn', run: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d' },
  });
  hub.scripted.push({ kind: 'no-answer', reason: 'x' });
  const gate = running.untilHeld(running.log().identity.identity, entry.sequence);
  running.reportNow();
  await running.idle();
  controller.abort();
  await expect(gate).rejects.toBeDefined();
  await expect(running.checkInLogged()).rejects.toBeDefined();
  await expect(running.untilHeld(running.log().identity.identity, 1)).rejects.toBeDefined();
});

// The scope a test's Hub names.
const named: CaptureScope = { files: ['~/.zshrc'] };

test('an answer naming a scope the Agent does not hold has the Agent capture and report again at once', async () => {
  const adopted: CaptureScope[] = [];
  let held: CaptureScope | undefined;
  const {
    captures,
    hub,
    loop: running,
  } = start({
    adoptCaptureScope: (scope) => {
      adopted.push(scope);
      const changed = JSON.stringify(held) !== JSON.stringify(scope);
      held = scope;
      return changed;
    },
    wrap: (send) => async (report) => {
      const outcome = await send(report);
      return outcome.kind === 'recorded' ? { ...outcome, captureScope: named } : outcome;
    },
  });
  await running.idle();
  // The first check-in learns the scope; one more check-in follows with no timer fired. The
  // answer to that one names the same scope, so no third check-in follows.
  expect(captures()).toBe(2);
  expect(adopted.length).toBeGreaterThan(2);
  expect(hub.reports.at(-1)?.after?.sequence).toBe(3);
});

test('an answer that names the scope held asks for no check-in', async () => {
  const adopted: CaptureScope[] = [];
  const { captures, loop: running } = start({
    adoptCaptureScope: (scope) => {
      adopted.push(scope);
      return false;
    },
    wrap: (send) => async (report) => {
      const outcome = await send(report);
      return outcome.kind === 'recorded' ? { ...outcome, captureScope: named } : outcome;
    },
  });
  await running.idle();
  expect(adopted.length).toBeGreaterThan(0);
  expect(adopted.every((scope) => scope === named)).toBe(true);
  expect(captures()).toBe(1);
});

test('an answer that names no scope asks for no check-in', async () => {
  const adopted: CaptureScope[] = [];
  const { captures, loop: running } = start({
    adoptCaptureScope: (scope) => {
      adopted.push(scope);
      return true;
    },
  });
  await running.idle();
  expect(adopted).toEqual([]);
  expect(captures()).toBe(1);
});

// The interval a test's Hub names in every recorded answer, while `says` holds a value: `undefined`
// names nothing about it.
function intervalHub(says: { interval?: number | null }) {
  return (send: Send): Send =>
    async (report) => {
      const outcome = await send(report);
      return outcome.kind === 'recorded' && says.interval !== undefined
        ? { ...outcome, checkInInterval: says.interval }
        : outcome;
    };
}

// A holder of the interval in the scratch state folder, run at `intervalSeconds` when it keeps none.
const intervalHolder = () =>
  holdCheckInInterval({
    optionSeconds: intervalSeconds,
    path: paths.checkInInterval,
    platform,
    warn: () => {},
  });

test('an answer naming a new interval replaces the wait under way and sends one prompt report naming it', async () => {
  const says: { interval?: number | null } = {};
  const holder = intervalHolder();
  const {
    captures,
    clock,
    hub,
    loop: running,
  } = start({ adoptCheckInInterval: holder.adopt, wrap: intervalHub(says) });
  await running.idle();
  expect(clock.live()).toEqual([interval * 1.05]);
  const before = hub.reports.length;
  says.interval = 600;
  running.reportNow();
  await running.idle();
  // The report that learned the interval, then one prompt report naming it, and no capture.
  expect(hub.reports.slice(before).map((report) => report.intervalSeconds)).toEqual([300, 600]);
  expect(captures()).toBe(1);
  expect(clock.live()).toEqual([600_000 * 1.05]);
  expect(readCheckInInterval(paths.checkInInterval)).toEqual({ seconds: 600 });
  // The next check-in waits the new interval too, and its report names it.
  clock.fire((ms) => ms === 600_000 * 1.05);
  await running.idle();
  expect(captures()).toBe(2);
  expect(hub.reports.at(-1)?.intervalSeconds).toBe(600);
  expect(clock.live()).toEqual([600_000 * 1.05]);
});

test('the interval an answer names caps the retry after no answer', async () => {
  const says: { interval?: number | null } = { interval: 60 };
  const {
    clock,
    hub,
    loop: running,
  } = start({
    adoptCheckInInterval: intervalHolder().adopt,
    wrap: intervalHub(says),
  });
  await running.idle();
  expect(clock.live()).toEqual([60_000 * 1.05]);
  for (let count = 0; count < 4; count += 1) {
    hub.scripted.push({ kind: 'no-answer', reason: 'the Agent could not reach the Hub' });
  }
  running.reportNow();
  await running.idle();
  const waits: number[] = [];
  for (let count = 0; count < 3; count += 1) {
    waits.push(clock.fire((ms) => ms !== 60_000 * 1.05));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each retry follows the last.
    await running.idle();
  }
  expect(waits).toEqual([30_000, 60_000, 60_000]);
});

test('null returns the Agent to its option interval, drops the one kept, and sends one prompt report', async () => {
  writeCheckInInterval(paths.checkInInterval, 600, platform);
  const holder = intervalHolder();
  const says: { interval?: number | null } = {};
  const {
    captures,
    clock,
    hub,
    loop: running,
  } = start({
    adoptCheckInInterval: holder.adopt,
    startSeconds: holder.current(),
    wrap: intervalHub(says),
  });
  await running.idle();
  expect(hub.reports.every((report) => report.intervalSeconds === 600)).toBe(true);
  expect(clock.live()).toEqual([600_000 * 1.05]);
  const before = hub.reports.length;
  says.interval = null;
  running.reportNow();
  await running.idle();
  expect(hub.reports.slice(before).map((report) => report.intervalSeconds)).toEqual([600, 300]);
  expect(captures()).toBe(1);
  expect(clock.live()).toEqual([interval * 1.05]);
  expect(readCheckInInterval(paths.checkInInterval)).toEqual({});
});

test('an answer naming nothing about the interval changes nothing', async () => {
  writeCheckInInterval(paths.checkInInterval, 600, platform);
  const holder = intervalHolder();
  const adopted: (number | null)[] = [];
  const {
    clock,
    hub,
    loop: running,
  } = start({
    adoptCheckInInterval: (value) => {
      adopted.push(value);
      return holder.adopt(value);
    },
    startSeconds: holder.current(),
  });
  await running.idle();
  running.reportNow();
  await running.idle();
  expect(adopted).toEqual([]);
  expect(hub.reports).toHaveLength(3);
  expect(hub.reports.every((report) => report.intervalSeconds === 600)).toBe(true);
  expect(clock.live()).toEqual([600_000 * 1.05]);
  expect(readCheckInInterval(paths.checkInInterval)).toEqual({ seconds: 600 });
});

test('an answer naming the interval the Agent runs at sends no prompt report and keeps the wait', async () => {
  const says: { interval?: number | null } = { interval: intervalSeconds };
  const {
    clock,
    hub,
    loop: running,
  } = start({
    adoptCheckInInterval: intervalHolder().adopt,
    wrap: intervalHub(says),
  });
  await running.idle();
  expect(hub.reports).toHaveLength(2);
  const scheduled = clock.pending.find((timer) => !timer.cancelled);
  running.reportNow();
  await running.idle();
  expect(hub.reports).toHaveLength(3);
  expect(scheduled?.cancelled).toBe(false);
  expect(clock.live()).toEqual([interval * 1.05]);
  // It is kept all the same, so the Agent runs at it from its next start too.
  expect(readCheckInInterval(paths.checkInInterval)).toEqual({ seconds: intervalSeconds });
});

// The bound on a drift pass in these tests.
const driftBoundMs = 200_000;
const isDriftBound = (ms: number): boolean => ms === driftBoundMs;

const snapshotOf = (checkedAt: string): DriftSnapshot => ({
  checkedAt,
  omitted: 0,
  things: [
    {
      detail: 'jq is not installed',
      formula: 'brew.formula',
      formulaVersion: 1,
      outcome: 'drifted',
      since: checkedAt,
      thing: 'brew.formula:jq',
    },
  ],
});

// A drift pass that gives a snapshot named for how many passes ran, and counts them.
function driftOf({
  runsHeld = () => 0,
  before = async () => {},
}: { readonly runsHeld?: () => number; readonly before?: () => Promise<void> } = {}) {
  const passes: AbortSignal[] = [];
  const drift = {
    boundMs: driftBoundMs,
    pass: async (signal: AbortSignal) => {
      passes.push(signal);
      await before();
      return snapshotOf(`2026-12-01T00:00:0${passes.length}.000Z`);
    },
    runsHeld,
  };
  return { drift, passes };
}

test('a scheduled check-in re-checks after its capture and carries the snapshot until a report with it is recorded', async () => {
  const order: string[] = [];
  const { drift, passes } = driftOf({ before: async () => void order.push('pass') });
  const {
    clock,
    hub,
    loop: running,
  } = start({
    capture: async () => {
      order.push('capture');
      return outcomesOf(1);
    },
    drift,
  });
  await running.idle();
  expect(order).toEqual(['capture', 'pass']);
  expect(hub.reports.map((report) => report.drift)).toEqual([
    snapshotOf('2026-12-01T00:00:01.000Z'),
    undefined,
  ]);
  clock.fire(isCheckIn);
  await running.idle();
  expect(passes).toHaveLength(2);
  expect(hub.reports.at(-1)?.drift).toEqual(snapshotOf('2026-12-01T00:00:02.000Z'));
});

test('a prompt report carries no drift', async () => {
  const { drift } = driftOf();
  const { hub, loop: running } = start({ drift });
  await running.idle();
  const before = hub.reports.length;
  running.reportNow();
  await running.idle();
  expect(hub.reports.length).toBeGreaterThan(before);
  expect(hub.reports.slice(before).map((report) => report.drift)).toEqual([undefined]);
});

test('a check-in while a run is held does not re-check, and its reports carry no drift', async () => {
  const { drift, passes } = driftOf({ runsHeld: () => 1 });
  const { hub, loop: running } = start({ drift });
  await running.idle();
  expect(passes).toEqual([]);
  expect(hub.reports.every((report) => report.drift === undefined)).toBe(true);
});

test('a run accepted during the pass drops its snapshot', async () => {
  // The loop, once started, which the pass drops its snapshot through, as a push would.
  const started: { loop?: CheckInLoop } = {};
  const { drift } = driftOf({
    before: async () => {
      started.loop?.dropDrift();
    },
  });
  const { hub, loop: running } = start({ drift });
  started.loop = running;
  await running.idle();
  expect(hub.reports.every((report) => report.drift === undefined)).toBe(true);
});

test('a snapshot rides each report of its check-in until one is recorded, even after a move aside', async () => {
  const { drift } = driftOf();
  const { hub, loop: running } = start({ drift });
  hub.scripted.push({ kind: 'conflict' });
  await running.idle();
  expect(hub.reports.slice(0, 2).map((report) => report.drift?.checkedAt)).toEqual([
    '2026-12-01T00:00:01.000Z',
    '2026-12-01T00:00:01.000Z',
  ]);
  expect(hub.reports.slice(2).every((report) => report.drift === undefined)).toBe(true);
});

test('a run accepted before a report with the snapshot is recorded drops it from the reports after', async () => {
  const { drift } = driftOf();
  let first = true;
  const { hub, loop: running } = start({
    drift,
    wrap: (send) => async (report) => {
      if (first) {
        first = false;
        running.dropDrift();
      }
      return send(report);
    },
  });
  hub.scripted.push({ kind: 'conflict' });
  await running.idle();
  expect(hub.reports[0]?.drift).toBeDefined();
  expect(hub.reports.slice(1).every((report) => report.drift === undefined)).toBe(true);
});

test('a pass that passes its bound is abandoned, so the report carries no drift, with a warning', async () => {
  const never = Promise.withResolvers<void>();
  const { drift, passes } = driftOf({ before: async () => never.promise });
  const { clock, hub, loop: running, warnings } = start({ drift });
  await expect.poll(() => passes.length).toBe(1);
  clock.fire(isDriftBound);
  await running.idle();
  expect(passes[0]?.aborted).toBe(true);
  expect(hub.reports.length).toBeGreaterThan(0);
  expect(hub.reports.every((report) => report.drift === undefined)).toBe(true);
  expect(warnings).toEqual([expect.stringContaining('200 s')]);
  never.resolve();
});

test('a pass that fails is warned of, and the check-in still reports, without drift', async () => {
  const { drift } = driftOf({
    before: async () => {
      throw new Error('the kept state could not be read');
    },
  });
  const { hub, loop: running, warnings } = start({ drift });
  await running.idle();
  expect(hub.reports.length).toBeGreaterThan(0);
  expect(hub.reports.every((report) => report.drift === undefined)).toBe(true);
  expect(warnings).toEqual([expect.stringContaining('the kept state could not be read')]);
});
