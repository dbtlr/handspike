import { newInstanceIdentity, newRunIdentity } from '@handspike/api/identity.js';
import type { LogIdentity, RunIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import type { Report, ReportEntry } from '@handspike/api/report.js';
import { maxHeldRuns, runOperationSchema } from '@handspike/api/run.js';
import type { RunOperation } from '@handspike/api/run.js';
import { redactString } from '@handspike/engine/capture/redact.js';
import { OutcomeUnknownError } from '@handspike/engine/executor/bounded.js';
import { createLocalExecutor } from '@handspike/engine/executor/local.js';
import { scriptedExecutor } from '@handspike/engine/executor/scripted.js';
import { withSudo } from '@handspike/engine/executor/sudo.js';
import type { Kept } from '@handspike/engine/formula/drift.js';
import { operation as planOperation } from '@handspike/engine/formula/formula.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import type { RunContext } from '@handspike/engine/formula/run.js';
import { packageFormula } from '@handspike/engine/formulas/packages.js';
import { policyId, updateFormula } from '@handspike/engine/formulas/updates.js';
import { authorizationHold } from '@handspike/engine/formulas/upgrades.js';
import { scriptedApt } from '@handspike/engine/packages/apt-fixture.js';
import { packageItem } from '@handspike/engine/packages/schema.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { startCheckIns } from '../report/check-in.js';
import type { CheckInLoop, Timers } from '../report/check-in.js';
import type { ReportOutcome } from '../report/hub-client.js';
import type { AgentStatePaths } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import { moveAsideForConflict, openLocalLog } from '../state/log.js';
import type { LocalLog, LogEntry } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { agentActivity } from './activity.js';
import { settleRunsAtStart } from './at-start.js';
import { endedByHubDetail, startRunQueue } from './queue.js';
import type { KeptWriter, RunQueue, RunQueueOptions, RunsLoop } from './queue.js';

const platform = process.platform;
const instance = newInstanceIdentity();

let paths: AgentStatePaths;
let controller: AbortController;
let loop: CheckInLoop | undefined;
let queue: RunQueue | undefined;
// The release of every step a test held, so teardown frees a step a failed test left held.
let holds: (() => void)[] = [];

beforeEach(() => {
  paths = makeScratchState(process.getuid?.() ?? 0, platform);
  controller = new AbortController();
  holds = [];
});

afterEach(async () => {
  controller.abort();
  for (const release of holds) {
    release();
  }
  await queue?.idle();
  await loop?.idle();
  loop?.log().close();
  loop = undefined;
  queue = undefined;
});

// Timers that only fire by hand; the tests here never fire them, so no check-in is scheduled in.
const stillTimers: Timers = { set: () => () => {} };

// A Hub that keeps what it is sent, unless it is offline or a test scripts the
// next answers.
function fakeHub() {
  const held = new Map<string, ReportEntry[]>();
  const scripted: ReportOutcome[] = [];
  const hub = {
    // The runs every recorded answer ends, as a Hub that gave up on them names them.
    ending: [] as RunIdentity[],
    held,
    // The last sequence the Hub holds of the log `identity`.
    last: (identity: string): number => held.get(identity)?.at(-1)?.sequence ?? 0,
    offline: false,
    scripted,
    send: async (report: Report): Promise<ReportOutcome> => {
      reportSchema.parse(report);
      const next = scripted.shift();
      if (next !== undefined) {
        return next;
      }
      if (hub.offline) {
        return { kind: 'no-answer', reason: 'the Agent could not reach the Hub' };
      }
      const kept = held.get(report.log.identity) ?? [];
      held.set(report.log.identity, kept);
      for (const entry of report.entries) {
        if (entry.sequence === kept.length + 1) {
          kept.push(entry);
        }
      }
      const last = kept.at(-1);
      return {
        ...(hub.ending.length > 0 && { endRuns: hub.ending }),
        kind: 'recorded',
        ...(last && { last: { digest: last.digest, sequence: last.sequence } }),
      };
    },
  };
  return hub;
}

// A formula whose operations each name a step. A step applies once and then holds; a step named
// `fail-…` fails its apply; a step whose name `holding` holds waits there until released.
function stepFormula(hub: ReturnType<typeof fakeHub>) {
  const done = new Set<string>();
  const applied: string[] = [];
  // What the Hub held of the log when each step was probed, by step.
  const heldAtProbe = new Map<string, number>();
  const holding = new Map<string, PromiseWithResolvers<void>>();
  const formula: Formula<{ name: string }, boolean> = {
    apply: async (_context, { name }) => {
      applied.push(name);
      await holding.get(name)?.promise;
      if (name.startsWith('fail-')) {
        return { detail: `${name} failed on purpose`, ok: false };
      }
      done.add(name);
      return { detail: `applied ${name}`, ok: true };
    },
    check: (_inputs, found) => found,
    describe: ({ name }) => `step ${name}`,
    inputs: z.strictObject({ name: z.string() }),
    name: 'test.step',
    privilege: 'user',
    probe: async (_context, { name }) => {
      heldAtProbe.set(name, loop === undefined ? 0 : hub.last(loop.log().identity.identity));
      return { found: done.has(name), known: true };
    },
    subject: ({ name }) => name,
    version: 1,
  };
  const hold = (name: string): (() => void) => {
    const gate = Promise.withResolvers<void>();
    holding.set(name, gate);
    const release = () => gate.resolve();
    holds.push(release);
    return release;
  };
  return { applied, formula, heldAtProbe, hold };
}

const step = (
  name: string,
  { attended = false, requires = [] as string[] } = {},
): RunOperation => ({
  attended,
  barrier: false,
  formula: 'test.step',
  formulaVersion: 1,
  id: `test.step:${name}`,
  inputs: { name },
  requires: requires.map((each) => `test.step:${each}`),
});

// `runsLoop` gives the queue its view of the loop, so a test can act between the loop and the queue.
function start({
  networkTimeoutMs = 1000,
  refresh = async () => true,
  authorize = undefined as RunQueueOptions['authorize'],
  endAtStart = [] as RunIdentity[],
  kept = undefined as KeptWriter | undefined,
  executor = undefined as RunQueueOptions['executor'] | undefined,
  runner = undefined as RunQueueOptions['runner'],
  // What the first capture, the one at start, does first.
  firstCapture = undefined as (() => Promise<void>) | undefined,
  log = undefined as LocalLog | undefined,
  runsLoop = (running: CheckInLoop): RunsLoop => running,
  // Formulas the queue holds besides `test.step`.
  formulas = [] as Formula[],
} = {}) {
  const hub = fakeHub();
  const steps = stepFormula(hub);
  const warnings: string[] = [];
  // What the next capture does first, once: a test sets it to make that capture wait or throw.
  const nextCapture = { before: firstCapture };
  let captures = 0;
  let time = Date.parse('2026-12-01T00:00:00.000Z');
  const clock = () => {
    time += 1000;
    return new Date(time);
  };
  loop = startCheckIns({
    // Each capture finds something new, so each logs one `observed` entry.
    capture: async () => {
      const before = nextCapture.before;
      nextCapture.before = undefined;
      await before?.();
      captures += 1;
      return [{ data: { capture: captures }, provider: 'probe', status: 'captured', summary: '' }];
    },
    clock,
    completedAttempts: () => [],
    facts: () => ({ formulas: [], instance, versions: { agent: '0.4.0' } }),
    intervalSeconds: 300,
    log: log ?? openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform }),
    moveAside: (old, now) => moveAsideForConflict(old, { now, paths, platform }),
    random: () => 0.5,
    scheduled: () => queue?.scheduled(),
    send: hub.send,
    signal: controller.signal,
    timers: stillTimers,
    warn: (message) => warnings.push(message),
  });
  queue = startRunQueue({
    network: { path: paths.networkHold, platform, refresh, timeoutMs: networkTimeoutMs },
    ...(authorize ? { authorize } : {}),
    backupDir: () => `${paths.folder}/backups`,
    clock,
    endAtStart,
    executor: executor ?? createLocalExecutor(paths.folder, async () => undefined),
    formulas: new Map([
      ['test.step', steps.formula as Formula],
      ...formulas.map((each): [string, Formula] => [each.name, each]),
    ]),
    kept: kept ?? { apply: () => {} },
    loop: runsLoop(loop),
    ...(runner === undefined ? {} : { runner }),
    signal: controller.signal,
  });
  return { captures: nextCapture, hub, loop, queue, steps, warnings };
}

const currentLog = (running: CheckInLoop): LogIdentity => running.log().identity.identity;

const push = (running: CheckInLoop, runs: RunQueue, run: RunIdentity, operations: RunOperation[]) =>
  runs.push({ log: currentLog(running), operations, run });

// The entries of the open log, each as `<kind> <what>`: the event of a run entry, the operation and
// status of an operation entry.
function story(log: LocalLog, run?: RunIdentity): string[] {
  return log.readSince(0, 1000).flatMap((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    if (run !== undefined && entry.kind !== 'observed' && payload.run !== run) {
      return [];
    }
    if (entry.kind === 'run') {
      return [`run ${String(payload.event)}`];
    }
    if (entry.kind === 'operation') {
      return [`${String(payload.operation)} ${String(payload.status)}`];
    }
    return run === undefined ? ['observed'] : [];
  });
}

const ended = (log: LocalLog, run: RunIdentity): LogEntry | undefined =>
  log.runEntries(run).find((entry) => (entry.payload as { event?: unknown }).event === 'ended');

test('a push is accepted by logging it, and the answer names that entry', async () => {
  const { loop: running, queue: runs } = start();
  await running.idle();
  const run = newRunIdentity();
  const answer = push(running, runs, run, [step('a'), step('b')]);
  const [accepted] = running.log().runEntries(run);
  expect(accepted?.payload).toEqual({
    event: 'accepted',
    operations: ['test.step:a', 'test.step:b'],
    run,
  });
  expect(answer).toEqual({
    body: {
      entry: { digest: accepted?.digest, log: currentLog(running), sequence: accepted?.sequence },
      outcome: 'accepted',
      run,
    },
    status: 202,
  });
});

test('a push of a run already accepted answers the same entry, and the run is carried out once', async () => {
  const { loop: running, queue: runs, steps } = start();
  const run = newRunIdentity();
  const first = push(running, runs, run, [step('a')]);
  const again = push(running, runs, run, [step('a'), step('other')]);
  expect(again).toEqual(first);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(push(running, runs, run, [step('a')])).toEqual(first);
  await runs.idle();
  expect(steps.applied).toEqual(['a']);
  expect(story(running.log(), run).filter((line) => line === 'run accepted')).toHaveLength(1);
});

test('a push is answered in the fixed order: log_changed, accepted, withdrawn, too_many_runs', async () => {
  const { hub, loop: running, queue: runs } = start();
  hub.offline = true;
  const runs8 = Array.from({ length: maxHeldRuns }, () => newRunIdentity());
  const answers = runs8.map((run) => push(running, runs, run, [step(run)]));
  expect(answers.every((answer) => answer.status === 202)).toBe(true);
  expect(runs.held()).toBe(maxHeldRuns);

  // Another run is refused while eight are held, and nothing of it is logged.
  const ninth = newRunIdentity();
  const before = running.log().lastSequence();
  expect(push(running, runs, ninth, [step('ninth')])).toEqual({
    body: { code: 'too_many_runs' },
    status: 503,
  });
  expect(running.log().lastSequence()).toBe(before);

  // A run already accepted is answered with its acceptance, not refused for the eight held.
  expect(push(running, runs, runs8[0]!, [step('x')])).toEqual(answers[0]);

  // A run withdrawn is refused as withdrawn, not for the eight held.
  expect(runs.withdraw({ log: currentLog(running), run: ninth }).body).toMatchObject({
    outcome: 'withdrawn',
  });
  expect(push(running, runs, ninth, [step('ninth')])).toEqual({
    body: { code: 'withdrawn' },
    status: 409,
  });

  // A push naming another log is refused first, whatever the log holds of the run.
  const other = crypto.randomUUID() as LogIdentity;
  for (const run of [runs8[0]!, ninth, newRunIdentity()]) {
    expect(runs.push({ log: other, operations: [step('y')], run })).toEqual({
      body: { code: 'log_changed' },
      status: 409,
    });
  }
  expect(runs.held()).toBe(maxHeldRuns);
});

test('a withdrawal before acceptance logs withdrawn, and a later push of that run is refused', async () => {
  const { loop: running, queue: runs, steps } = start();
  await running.idle();
  const run = newRunIdentity();
  const answer = runs.withdraw({ log: currentLog(running), run });
  const [withdrawn] = running.log().runEntries(run);
  expect(withdrawn?.payload).toEqual({ event: 'withdrawn', run });
  expect(answer).toEqual({
    body: {
      entry: { digest: withdrawn?.digest, log: currentLog(running), sequence: withdrawn?.sequence },
      outcome: 'withdrawn',
      run,
    },
    status: 200,
  });
  expect(push(running, runs, run, [step('a')])).toEqual({
    body: { code: 'withdrawn' },
    status: 409,
  });
  await runs.idle();
  expect(steps.applied).toEqual([]);
  expect(story(running.log(), run)).toEqual(['run withdrawn']);
});

test('a withdrawal after acceptance answers the acceptance and logs nothing', async () => {
  const { loop: running, queue: runs } = start();
  const run = newRunIdentity();
  const accepted = push(running, runs, run, [step('a')]);
  const length = running.log().runEntries(run).length;
  expect(runs.withdraw({ log: currentLog(running), run })).toEqual({
    body: accepted.body,
    status: 200,
  });
  expect(running.log().runEntries(run)).toHaveLength(length);
});

test('a withdrawal naming another log is refused as log_changed and logs nothing', async () => {
  const { loop: running, queue: runs } = start();
  const before = running.log().lastSequence();
  expect(runs.withdraw({ log: crypto.randomUUID() as LogIdentity, run: newRunIdentity() })).toEqual(
    { body: { code: 'log_changed' }, status: 409 },
  );
  expect(running.log().lastSequence()).toBe(before);
});

test('an operation starts only once the Hub holds its working entry', async () => {
  const { hub, loop: running, queue: runs, steps } = start();
  hub.offline = true;
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  await expect
    .poll(() => story(running.log(), run))
    .toEqual(['run accepted', 'test.step:a working']);
  await running.idle();
  // The Hub cannot be reached, so the operation waits and nothing of it is carried out.
  expect(steps.applied).toEqual([]);
  expect(steps.heldAtProbe.size).toBe(0);

  hub.offline = false;
  running.reportNow();
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  const working = running
    .log()
    .runEntries(run)
    .find((entry) => (entry.payload as { status?: unknown }).status === 'working');
  expect(steps.heldAtProbe.get('a')).toBeGreaterThanOrEqual(working?.sequence ?? Infinity);
  expect(steps.applied).toEqual(['a']);
});

test('a run the Hub ended while the Node was away starts no further operation, and ends', async () => {
  const { hub, loop: running, queue: runs, steps } = start();
  const run = newRunIdentity();
  const release = steps.hold('a');
  push(running, runs, run, [
    step('a'),
    step('b', { requires: ['a'] }),
    step('c', { requires: ['b'] }),
  ]);
  await expect.poll(() => steps.applied).toEqual(['a']);
  await running.idle();
  // The Node goes away while `a` works. The Agent finishes it and waits to start `b`.
  hub.offline = true;
  release();
  await expect.poll(() => story(running.log(), run).at(-1)).toBe('test.step:b working');
  await running.idle();
  hub.offline = false;
  hub.ending = [run];
  running.reportNow();
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(steps.applied).toEqual(['a']);
  expect(story(running.log(), run).slice(2)).toEqual([
    'test.step:a completed',
    'test.step:b working',
    'test.step:b skipped',
    'test.step:c skipped',
    'run ended',
  ]);
  const skipped = running.log().runEntries(run).at(-2)?.payload;
  expect(skipped).toMatchObject({ detail: endedByHubDetail });
  // The Agent goes on with work of its own.
  const next = newRunIdentity();
  push(running, runs, next, [step('d')]);
  await expect.poll(() => ended(running.log(), next)).toBeDefined();
  expect(steps.applied).toEqual(['a', 'd']);
});

test('an ended operation says whether its apply started, which a check that holds or fails never does', async () => {
  const { formula } = stepFormula(fakeHub());
  const checked: Formula<{ name: string }, boolean> = {
    ...formula,
    name: 'test.checked',
    probe: async (_context, { name }) => {
      if (name === 'broken') {
        throw new Error('check exited 3');
      }
      return { found: name === 'holds', known: true };
    },
  };
  const { loop: running, queue: runs } = start({ formulas: [checked] });
  const run = newRunIdentity();
  const probed = (name: string): RunOperation => ({
    ...step(name),
    formula: 'test.checked',
    id: `test.checked:${name}`,
  });
  push(running, runs, run, [
    step('applies'),
    step('fail-apply'),
    probed('holds'),
    probed('broken'),
    probed('still-fails'),
  ]);
  await runs.idle();
  const endings = running
    .log()
    .runEntries(run)
    .map(({ payload }) => payload as Record<string, unknown>)
    .filter(({ status }) => status === 'completed' || status === 'failed')
    .map(({ applyStarted, operation, status }) => [operation, status, applyStarted]);
  expect(endings).toEqual([
    ['test.step:applies', 'completed', true],
    ['test.step:fail-apply', 'failed', true],
    ['test.checked:holds', 'completed', undefined],
    ['test.checked:broken', 'failed', undefined],
    ['test.checked:still-fails', 'failed', true],
  ]);
});

test('an operation that a program may still carry out is reported as interrupted, and nothing starts after it', async () => {
  const { formula } = stepFormula(fakeHub());
  const escaped: Formula<{ name: string }, boolean> = {
    ...formula,
    apply: async () => {
      throw new OutcomeUnknownError('it may still run');
    },
    name: 'test.escaped',
  };
  const { loop: running, queue: runs, steps } = start({ formulas: [escaped] });
  const run = newRunIdentity();
  push(running, runs, run, [
    { ...step('x'), formula: 'test.escaped', id: 'test.escaped:x' },
    step('after'),
  ]);
  await runs.idle();
  expect(
    running
      .log()
      .runEntries(run)
      .map(({ payload }) => payload),
  ).toContainEqual({
    applyStarted: true,
    detail: 'it may still run',
    interrupted: true,
    operation: 'test.escaped:x',
    run,
    status: 'failed',
  });
  expect(steps.applied).toEqual([]);
});

test('a run the Hub ended before the Agent began it starts nothing', async () => {
  const { hub, loop: running, queue: runs, steps } = start();
  hub.offline = true;
  const run = newRunIdentity();
  push(running, runs, run, [step('a'), step('b')]);
  await expect.poll(() => story(running.log(), run).at(-1)).toBe('test.step:a working');
  await running.idle();
  hub.offline = false;
  hub.ending = [run];
  running.reportNow();
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(steps.applied).toEqual([]);
  expect(steps.heldAtProbe.size).toBe(0);
});

test('each status is logged as it lands, and the run ends after a capture that follows its last one', async () => {
  const { hub, loop: running, queue: runs } = start();
  await running.idle();
  const run = newRunIdentity();
  push(running, runs, run, [step('a'), step('fail-b'), step('c', { requires: ['fail-b'] })]);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  await runs.idle();
  await running.idle();
  const lines = story(running.log());
  const tail = lines.slice(lines.indexOf('run accepted'));
  expect(tail).toEqual([
    'run accepted',
    'test.step:a working',
    'test.step:a completed',
    'test.step:fail-b working',
    'test.step:fail-b failed',
    'test.step:c skipped',
    'observed',
    'run ended',
  ]);
  const detail = (operation: string) =>
    running
      .log()
      .runEntries(run)
      .map((entry) => entry.payload as { operation?: string; detail?: string })
      .findLast((payload) => payload.operation === operation)?.detail;
  expect(detail('test.step:fail-b')).toContain('failed on purpose');
  expect(detail('test.step:c')).toContain('test.step:fail-b');
  // The Hub holds everything, the run's end included.
  expect(hub.last(currentLog(running))).toBe(running.log().lastSequence());
});

test('a failed attended operation stops the run, so the pushed flag reaches the runner', async () => {
  const { loop: running, queue: runs } = start();
  const run = newRunIdentity();
  push(running, runs, run, [step('fail-a', { attended: true }), step('b')]);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    'test.step:fail-a working',
    'test.step:fail-a failed',
    'test.step:b skipped',
    'run ended',
  ]);
});

test('each status names the operation pushed, even when two identities redact to the same text', async () => {
  const { loop: running, queue: runs } = start();
  // B's subject holds a token, so its identity redacts to text that A's identity is literally.
  const tokenName = `ghp_${'A'.repeat(36)}`;
  const aName = redactString(`test.step:${tokenName}`).slice('test.step:'.length);
  const b = step(tokenName, { requires: [aName] });
  const a = step(aName);
  const run = newRunIdentity();
  push(running, runs, run, [b, a]);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    `${a.id} working`,
    `${a.id} completed`,
    `${b.id} failed`,
    'run ended',
  ]);
});

test('runs are worked one at a time, in the order they were accepted', async () => {
  const { loop: running, queue: runs, steps } = start();
  const first = newRunIdentity();
  const second = newRunIdentity();
  const third = newRunIdentity();
  push(running, runs, first, [step('a1'), step('a2')]);
  push(running, runs, second, [step('b1')]);
  push(running, runs, third, [step('c1')]);
  await expect.poll(() => ended(running.log(), third)).toBeDefined();
  expect(steps.applied).toEqual(['a1', 'a2', 'b1', 'c1']);
  const lines = story(running.log()).filter((line) => !line.startsWith('run accepted'));
  // Each run ends before the next one's first operation starts.
  expect(lines.filter((line) => line !== 'observed')).toEqual([
    'test.step:a1 working',
    'test.step:a1 completed',
    'test.step:a2 working',
    'test.step:a2 completed',
    'run ended',
    'test.step:b1 working',
    'test.step:b1 completed',
    'run ended',
    'test.step:c1 working',
    'test.step:c1 completed',
    'run ended',
  ]);
  expect(runs.held()).toBe(0);
});

test('a move aside lets the working operation finish, drops every run, and logs nothing of them in the new log', async () => {
  const { hub, loop: running, queue: runs, steps } = start();
  const release = steps.hold('slow');
  const first = newRunIdentity();
  const second = newRunIdentity();
  push(running, runs, first, [step('slow'), step('after', { requires: ['slow'] })]);
  push(running, runs, second, [step('other')]);
  await expect.poll(() => steps.applied).toEqual(['slow']);
  const old = currentLog(running);

  hub.scripted.push({ kind: 'conflict' });
  running.reportNow();
  await expect.poll(() => currentLog(running)).not.toBe(old);
  expect(runs.held()).toBe(0);

  release();
  await runs.idle();
  await running.idle();
  expect(steps.applied).toEqual(['slow']);
  expect(story(running.log())).toEqual(['observed']);
  // A push naming the old log is refused; one naming the new log is accepted.
  expect(runs.push({ log: old, operations: [step('d')], run: newRunIdentity() }).status).toBe(409);
  expect(push(running, runs, newRunIdentity(), [step('d')]).status).toBe(202);
});

test('a move aside rejects a wait at the gate, so the operation waiting there never starts', async () => {
  const { hub, loop: running, queue: runs, steps } = start();
  hub.offline = true;
  const run = newRunIdentity();
  push(running, runs, run, [step('a'), step('b')]);
  await expect
    .poll(() => story(running.log(), run))
    .toEqual(['run accepted', 'test.step:a working']);
  await running.idle();

  hub.offline = false;
  hub.scripted.push({ kind: 'conflict' });
  running.reportNow();
  await runs.idle();
  await running.idle();
  expect(steps.applied).toEqual([]);
  expect(steps.heldAtProbe.size).toBe(0);
  expect(story(running.log())).toEqual(['observed']);
  expect(runs.held()).toBe(0);
});

test('a stop lets the working operation finish and logs it, starts nothing more, and ends no run', async () => {
  const { loop: running, queue: runs, steps } = start();
  const release = steps.hold('slow');
  const run = newRunIdentity();
  const queued = newRunIdentity();
  push(running, runs, run, [step('slow'), step('next')]);
  push(running, runs, queued, [step('later')]);
  await expect.poll(() => steps.applied).toEqual(['slow']);
  controller.abort();
  release();
  await runs.idle();
  expect(steps.applied).toEqual(['slow']);
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    'test.step:slow working',
    'test.step:slow completed',
  ]);
  expect(story(running.log(), queued)).toEqual(['run accepted']);
});

test('runs held at start end once the capture of the check-in at start has logged, before any pushed run', async () => {
  const log = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const held = newRunIdentity();
  log.append({
    kind: 'run',
    occurredAt: '2026-12-01T00:00:00.000Z',
    payload: { event: 'accepted', operations: ['test.step:a'], run: held },
  });
  const { loop: running, queue: runs } = start({ endAtStart: [held], log });
  const pushed = newRunIdentity();
  push(running, runs, pushed, [step('b')]);
  await expect.poll(() => ended(running.log(), pushed)).toBeDefined();
  expect(story(running.log())).toEqual([
    'run accepted',
    'run accepted',
    'observed',
    'run ended',
    'test.step:b working',
    'test.step:b completed',
    'observed',
    'run ended',
  ]);
  expect(ended(running.log(), held)?.sequence).toBe(4);
});

test('runs held at start still end when the capture of the check-in at start throws', async () => {
  const log = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const held = newRunIdentity();
  log.append({
    kind: 'run',
    occurredAt: '2026-12-01T00:00:00.000Z',
    payload: { event: 'accepted', operations: ['test.step:a'], run: held },
  });
  const { loop: running, warnings } = start({
    endAtStart: [held],
    firstCapture: async () => {
      throw new Error('the capture broke');
    },
    log,
  });
  await expect.poll(() => ended(running.log(), held)).toBeDefined();
  expect(warnings.join('\n')).toContain('the capture broke');
});

test('runs held at start end once, though the queue goes idle and starts again', async () => {
  const log = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const held = newRunIdentity();
  log.append({
    kind: 'run',
    occurredAt: '2026-12-01T00:00:00.000Z',
    payload: { event: 'accepted', operations: ['test.step:a'], run: held },
  });
  const { loop: running, queue: runs } = start({ endAtStart: [held], log });
  await expect.poll(() => ended(running.log(), held)).toBeDefined();
  await runs.idle();
  const pushed = newRunIdentity();
  push(running, runs, pushed, [step('b')]);
  await expect.poll(() => ended(running.log(), pushed)).toBeDefined();
  await runs.idle();
  expect(story(running.log(), held)).toEqual(['run accepted', 'run ended']);
});

// A log that refuses each entry `refuses` names, as a full disk would, until `heal` is called.
function refusingLog(
  opened: LocalLog,
  refuses: (payload: Record<string, unknown>) => boolean,
): LocalLog {
  return {
    ...opened,
    append: (entry) => {
      if (refuses(entry.payload as Record<string, unknown>)) {
        throw new Error('the disk is full');
      }
      return opened.append(entry);
    },
  };
}

const acceptedEntry = (run: RunIdentity, operation = 'test.step:a') => ({
  kind: 'run' as const,
  occurredAt: '2026-12-01T00:00:00.000Z',
  payload: { event: 'accepted', operations: [operation], run },
});

test('an append that throws part way through the start endings ends the Agent, and a later start ends only the runs not ended', async () => {
  const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const first = newRunIdentity();
  const second = newRunIdentity();
  opened.append(acceptedEntry(first));
  opened.append(acceptedEntry(second));
  const log = refusingLog(opened, (payload) => payload.event === 'ended' && payload.run === second);
  const { loop: running, queue: runs } = start({ endAtStart: [first, second], log });
  const failure = await running.failure;
  expect(failure.message).toContain('the disk is full');
  await runs.idle();
  expect(ended(opened, first)).toBeDefined();
  expect(ended(opened, second)).toBeUndefined();
  // The next start settles from the log alone and ends only what is not ended.
  expect(settleRunsAtStart(opened, '2026-12-01T00:10:00.000Z')).toEqual([second]);
});

// Each entry a worked run appends, and the run's own, for the tests of the Agent ending over one.
const workingEntry = (payload: Record<string, unknown>) =>
  payload.status === 'working' && payload.operation === 'test.step:a';
const statusEntry = (payload: Record<string, unknown>) => payload.status === 'completed';
const endedEntry = (payload: Record<string, unknown>) => payload.event === 'ended';

test.each([
  ['an operation’s working entry', workingEntry, ['run accepted']],
  ['an operation’s status', statusEntry, ['run accepted', 'test.step:a working']],
  [
    'a run’s ended entry',
    endedEntry,
    ['run accepted', 'test.step:a working', 'test.step:a completed'],
  ],
])(
  'an append of %s that throws ends the Agent, leaving the run unended',
  async (_name, refuses, told) => {
    const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
    const { loop: running, queue: runs } = start({ log: refusingLog(opened, refuses) });
    await running.idle();
    const run = newRunIdentity();
    push(running, runs, run, [step('a')]);
    const failure = await running.failure;
    expect(failure.message).toContain(`run ${run}`);
    expect(failure.message).toContain('the disk is full');
    await runs.idle();
    expect(story(opened, run)).toEqual(told);
    // The next start ends the run from the log.
    expect(settleRunsAtStart(opened, '2026-12-01T00:10:00.000Z')).toEqual([run]);
  },
);

test('the Agent ending over one run starts no other', async () => {
  const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const { loop: running, queue: runs, steps } = start({ log: refusingLog(opened, workingEntry) });
  await running.idle();
  push(running, runs, newRunIdentity(), [step('a')]);
  const other = newRunIdentity();
  push(running, runs, other, [step('b')]);
  await running.failure;
  await runs.idle();
  expect(steps.applied).toEqual([]);
  expect(story(opened, other)).toEqual(['run accepted']);
});

test('a push whose append fails answers 503 and ends the Agent', async () => {
  const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const { loop: running, queue: runs } = start({
    log: refusingLog(opened, (payload) => payload.event === 'accepted'),
  });
  await running.idle();
  const run = newRunIdentity();
  const answer = push(running, runs, run, [step('a')]);
  expect(answer.status).toBe(503);
  expect(answer.body).toEqual({ code: 'agent_ending' });
  expect((await running.failure).message).toContain(`push of run ${run}`);
  expect(runs.held()).toBe(0);
});

test('a withdrawal whose append fails answers 503 and ends the Agent', async () => {
  const opened = openLocalLog({ now: '2026-12-01T00:00:00.000Z', paths, platform });
  const { loop: running, queue: runs } = start({
    log: refusingLog(opened, (payload) => payload.event === 'withdrawn'),
  });
  await running.idle();
  const run = newRunIdentity();
  const answer = runs.withdraw({ log: currentLog(running), run });
  expect(answer.status).toBe(503);
  expect(answer.body).toEqual({ code: 'agent_ending' });
  expect((await running.failure).message).toContain(`withdrawal of run ${run}`);
});

test('a push or a withdrawal once the Agent is ending answers 503 and logs nothing', async () => {
  const { loop: running, queue: runs } = start({
    kept: {
      apply: () => {
        throw new Error('the disk is full');
      },
    },
    runner: keepingRunner((op) => ({
      kept: { formula: 'test.step', formulaVersion: 1, kind: 'record', recorded: op.inputs },
      status: 'completed',
    })),
  });
  await running.idle();
  push(running, runs, newRunIdentity(), [step('a')]);
  await running.failure;
  const later = newRunIdentity();
  const pushed = push(running, runs, later, [step('b')]);
  expect(pushed.status).toBe(503);
  expect(pushed.body).toEqual({ code: 'agent_ending' });
  const withdrawn = newRunIdentity();
  const withdrawal = runs.withdraw({ log: currentLog(running), run: withdrawn });
  expect(withdrawal.status).toBe(503);
  expect(withdrawal.body).toEqual({ code: 'agent_ending' });
  await runs.idle();
  expect(story(running.log(), later)).toEqual([]);
  expect(story(running.log(), withdrawn)).toEqual([]);
});

test('a stop that lands as the gate opens starts nothing, so the operation is never carried out', async () => {
  const {
    loop: running,
    queue: runs,
    steps,
  } = start({
    // The Agent stops in the turn the Hub's answer opens the gate.
    runsLoop: (inner) => ({
      ...inner,
      untilHeld: async (identity, sequence) => {
        await inner.untilHeld(identity, sequence);
        controller.abort();
      },
    }),
  });
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  await expect.poll(() => controller.signal.aborted).toBe(true);
  await runs.idle();
  expect(steps.applied).toEqual([]);
  expect(steps.heldAtProbe.size).toBe(0);
  expect(story(running.log(), run)).toEqual(['run accepted', 'test.step:a working']);
});

test('a stop while the run waits on its capture ends no run', async () => {
  const { captures, loop: running, queue: runs } = start();
  await running.idle();
  const capturing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  captures.before = async () => {
    capturing.resolve();
    await release.promise;
  };
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  await capturing.promise;
  controller.abort();
  release.resolve();
  await runs.idle();
  await running.idle();
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    'test.step:a working',
    'test.step:a completed',
  ]);
});

test('a capture that throws logs nothing, and the run still ends', async () => {
  const { captures, loop: running, queue: runs, warnings } = start();
  await running.idle();
  captures.before = async () => {
    throw new Error('the capture broke');
  };
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  const lines = story(running.log());
  expect(lines.slice(lines.indexOf('run accepted'))).toEqual([
    'run accepted',
    'test.step:a working',
    'test.step:a completed',
    'run ended',
  ]);
  expect(warnings.join('\n')).toContain('the capture broke');
});

// A runner that ends each operation with the result and the kept state `outcome` gives it, as
// `runOperations` does once its `keep` is built.
const keepingRunner =
  (outcome: (op: RunOperation) => { status: 'completed' | 'failed'; kept: Kept }) =>
  async (context: RunContext, ops: readonly RunOperation[]) => {
    const results = [];
    for (const [index, op] of ops.entries()) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one operation at a time, as the runner works.
      await context.starting(op.id, op.id, index);
      const { kept, status } = outcome(op);
      const result = { detail: '', id: op.id, operation: op.id, status };
      // oxlint-disable-next-line eslint/no-await-in-loop -- each status lands in order.
      await context.ended?.(result, index, kept);
      results.push(result);
    }
    return results;
  };

test('what a completed operation keeps is stored before its completed entry is logged', async () => {
  // The log's story when the store was written, for each thing.
  const storedAfter = new Map<string, string[]>();
  const { loop: running, queue: runs } = start({
    kept: {
      apply: (thing) => {
        storedAfter.set(thing, story(running.log()));
      },
    },
    runner: keepingRunner((op) => ({
      kept: { formula: 'test.step', formulaVersion: 1, kind: 'record', recorded: op.inputs },
      status: 'completed',
    })),
  });
  await running.idle();
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  await expect.poll(() => ended(running.log(), run)).toBeDefined();
  expect(storedAfter.get('test.step:a')?.at(-1)).toBe('test.step:a working');
  expect(story(running.log(), run)).toContain('test.step:a completed');
});

test('each operation keeps its desired state in the store under the operation id pushed', async () => {
  const store = openKeptStore({ now: '2026-12-01T00:00:00.000Z', paths, platform, warn: () => {} });
  try {
    const { loop: running, queue: runs } = start({
      kept: store,
      runner: keepingRunner((op) => {
        if (op.id === 'test.step:gone') {
          return { kept: { kind: 'retire' }, status: 'completed' };
        }
        if (op.id === 'test.step:fail-b') {
          return { kept: { kind: 'none' }, status: 'failed' };
        }
        return {
          kept: { formula: 'test.step', formulaVersion: 1, kind: 'record', recorded: op.inputs },
          status: 'completed',
        };
      }),
    });
    store.apply(
      'test.step:gone',
      { formula: 'test.step', formulaVersion: 1, kind: 'record', recorded: {} },
      '2026-12-01T00:00:00.000Z',
    );
    await running.idle();
    const run = newRunIdentity();
    push(running, runs, run, [step('a'), step('fail-b'), step('gone')]);
    await expect.poll(() => ended(running.log(), run)).toBeDefined();
    expect(store.all().map(({ recorded, thing }) => ({ recorded, thing }))).toEqual([
      { recorded: { name: 'a' }, thing: 'test.step:a' },
    ]);
  } finally {
    store.close();
  }
});

test('an operation whose desired state cannot be kept is not logged as completed, and the Agent ends', async () => {
  const { loop: running, queue: runs } = start({
    kept: {
      apply: () => {
        throw new Error('the disk is full');
      },
    },
    runner: keepingRunner((op) => ({
      kept: { formula: 'test.step', formulaVersion: 1, kind: 'record', recorded: op.inputs },
      status: 'completed',
    })),
  });
  await running.idle();
  const run = newRunIdentity();
  push(running, runs, run, [step('a')]);
  const failure = await running.failure;
  expect(failure.message).toContain('the disk is full');
  await runs.idle();
  expect(story(running.log(), run)).toEqual(['run accepted', 'test.step:a working']);
  expect(settleRunsAtStart(running.log(), '2026-12-01T00:10:00.000Z')).toEqual([run]);
});

// An operation of `test.batched`, a formula that applies its operations together.
const item = (name: string): RunOperation => ({
  attended: false,
  barrier: false,
  formula: 'test.batched',
  formulaVersion: 1,
  id: `test.batched:${name}`,
  inputs: { name },
  requires: [],
});

test('a move aside during a batched apply keeps every item the batch reached, logs none, and starts nothing more', async () => {
  const done = new Set<string>();
  const release = Promise.withResolvers<void>();
  holds.push(release.resolve);
  const applying = Promise.withResolvers<void>();
  // A formula that applies its operations together, held inside its one `applyMany`.
  const batched: Formula<{ name: string }, boolean> = {
    apply: async () => ({ detail: 'applied alone', ok: false }),
    applyMany: async (_context, items) => {
      applying.resolve();
      await release.promise;
      for (const { inputs } of items) {
        done.add(inputs.name);
      }
      return { detail: 'applied together', ok: true };
    },
    check: (_inputs, found) => found,
    describe: ({ name }) => `batched ${name}`,
    inputs: z.strictObject({ name: z.string() }),
    name: 'test.batched',
    privilege: 'user',
    probe: async (_context, { name }) => ({ found: done.has(name), known: true }),
    subject: ({ name }) => name,
    version: 1,
  };
  const kept: string[] = [];
  const {
    hub,
    loop: running,
    queue: runs,
    steps,
  } = start({
    formulas: [batched],
    kept: { apply: (thing, what) => void kept.push(`${thing} ${what.kind}`) },
  });
  await running.idle();
  push(running, runs, newRunIdentity(), [item('a'), item('b'), item('c'), step('after')]);
  await applying.promise;
  const old = currentLog(running);
  hub.scripted.push({ kind: 'conflict' });
  running.reportNow();
  await expect.poll(() => currentLog(running)).not.toBe(old);
  release.resolve();
  await runs.idle();
  await running.idle();
  expect([...done].toSorted()).toEqual(['a', 'b', 'c']);
  expect(kept).toEqual(['test.batched:a record', 'test.batched:b record', 'test.batched:c record']);
  expect(story(running.log())).toEqual(['observed']);
  expect(steps.heldAtProbe.size).toBe(0);
});

test('a kept-store write that fails for an operation finishing after a move aside ends the Agent', async () => {
  const {
    hub,
    loop: running,
    queue: runs,
    steps,
  } = start({
    kept: {
      apply: () => {
        throw new Error('the disk is full');
      },
    },
  });
  const release = steps.hold('slow');
  push(running, runs, newRunIdentity(), [step('slow')]);
  await expect.poll(() => steps.applied).toEqual(['slow']);
  const old = currentLog(running);
  hub.scripted.push({ kind: 'conflict' });
  running.reportNow();
  await expect.poll(() => currentLog(running)).not.toBe(old);
  release();
  await runs.idle();
  const error = await running.failure;
  expect(error.message).toContain('could not keep the desired state');
});

test('a refused password skips the entire accepted run and a duplicate starts no second validation', async () => {
  let validations = 0;
  const {
    queue: runs,
    loop: running,
    steps,
  } = start({
    authorize: async () => {
      validations += 1;
      return { reason: 'sudo-password-refused' } as const;
    },
  });
  const run = newRunIdentity();
  const request = {
    log: currentLog(running),
    operations: [step('a'), step('b')],
    run,
    sudoPassword: 'example-secret',
  };
  runs.push(request);
  runs.push({ ...request, sudoPassword: 'other-secret' });
  await runs.idle();
  expect(validations).toBe(1);
  expect(steps.applied).toEqual([]);
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    'test.step:a skipped',
    'test.step:b skipped',
    'run ended',
  ]);
  const entries = JSON.stringify(running.log().runEntries(run));
  expect(entries).toContain('sudo-password-refused');
  expect(entries).not.toContain('secret');
});

// The one-run sudo password in the Agent: it reaches the validation and the elevated
// programs, and nothing the Agent keeps in its state folder, its log database and the log's own
// files, nor anything it reports to the Hub, when a program writes it back and when the Agent
// stops while it holds the password and replays its log after it starts again. Each value is a
// phrase of plain words, which no redaction by shape removes.

// A formula whose apply runs one program through its executor and gives what the program wrote,
// as its detail, or the message of what it threw: the most a formula could show of its output.
const echoFormula: Formula<{ name: string }, boolean> = {
  apply: async (context, { name }) => {
    try {
      const result = await context.executor.run('/usr/bin/true', [name]);
      return { detail: `${result?.stdout ?? ''} ${result?.stderr ?? ''}`, ok: false };
    } catch (error) {
      return { detail: error instanceof Error ? error.message : String(error), ok: false };
    }
  },
  check: () => false,
  describe: ({ name }) => `echo ${name}`,
  inputs: z.strictObject({ name: z.string() }),
  name: 'test.echo',
  privilege: 'user',
  probe: async () => ({ found: false, known: true }),
  subject: ({ name }) => name,
  version: 1,
};

const echo = (name: string): RunOperation => ({
  ...step(name),
  formula: 'test.echo',
  id: `test.echo:${name}`,
});

/** The files of the state folder that hold `value`, having read the log database and its log. */
function stateHolding(value: string): readonly string[] {
  const scan = scanFolder(paths.folder, value);
  expect(scan.scanned).toEqual(expect.arrayContaining(['log/agent.db', 'log/agent.db-wal']));
  return scan.holding;
}

test('elevated programs that write the sudo password back leave it in nothing the Agent keeps or reports', async () => {
  const password = 'velvet compass hums low';
  const received: string[] = [];
  const inputs: string[] = [];
  // The program the authorized executor starts writes its input, which begins with the password,
  // back on both streams, or throws it, as a broken supervisor could.
  const echoing = createLocalExecutor(paths.folder, async (_program, args, options) => {
    inputs.push(options?.input ?? '');
    if (args.includes('throws')) {
      throw new Error(`supervisor died reading ${options?.input ?? ''}`);
    }
    return { code: 1, stderr: `sudo: ${options?.input ?? ''}`, stdout: options?.input ?? '' };
  });
  const {
    queue: runs,
    loop: running,
    hub,
    warnings,
  } = start({
    authorize: async (_base, given, signal) => {
      received.push(given);
      return { executor: withSudo(echoing, given, signal) };
    },
    formulas: [echoFormula],
  });
  const run = newRunIdentity();
  runs.push({
    log: currentLog(running),
    operations: [echo('writes'), echo('throws')],
    run,
    sudoPassword: password,
  });
  await runs.idle();
  await running.idle();
  expect(received).toEqual([password]);
  expect(inputs).toHaveLength(2);
  expect(inputs.every((input) => input.startsWith(`${password}\n`))).toBe(true);
  expect(story(running.log(), run)).toEqual([
    'run accepted',
    'test.echo:writes working',
    'test.echo:writes failed',
    'test.echo:throws working',
    'test.echo:throws failed',
    'run ended',
  ]);
  const sent = JSON.stringify([...hub.held.values()]);
  expect(sent).toContain('sudo: ');
  expect(sent).toContain('could not run the authorized program');
  expect(textsHolding([sent, ...warnings], password)).toEqual([]);
  expect(stateHolding(password)).toEqual([]);
});

test('an Agent that stops while it validates the sudo password, then starts and replays its log, keeps it nowhere', async () => {
  const password = 'amber trellis leans west';
  const received: string[] = [];
  const validating = Promise.withResolvers<void>();
  const first = start({
    // Validation waits until the run's access ends, as a stalled sudo would.
    authorize: async (_base, given, signal) => {
      received.push(given);
      validating.resolve();
      const aborted = Promise.withResolvers<void>();
      signal.addEventListener('abort', () => aborted.resolve(), { once: true });
      await aborted.promise;
      return { reason: 'sudo-validation-failed' } as const;
    },
  });
  const run = newRunIdentity();
  first.queue.push({
    log: currentLog(first.loop),
    operations: [step('a')],
    run,
    sudoPassword: password,
  });
  await validating.promise;
  controller.abort();
  await first.queue.idle();
  await first.loop.idle();
  expect(received).toEqual([password]);
  expect(first.steps.applied).toEqual([]);
  expect(stateHolding(password)).toEqual([]);
  first.loop.log().close();

  // The Agent starts again on its state folder, ends the run it held, and reports its whole log
  // to a Hub that holds none of it, as after the Hub lost its copy.
  controller = new AbortController();
  const log = openLocalLog({ now: '2026-12-01T01:00:00.000Z', paths, platform });
  const endAtStart = settleRunsAtStart(log, '2026-12-01T01:00:00.000Z');
  expect(endAtStart).toEqual([run]);
  const second = start({ endAtStart: [...endAtStart], log });
  await second.queue.idle();
  await second.loop.idle();
  expect(ended(second.loop.log(), run)).toBeDefined();
  const replayed = [...second.hub.held.values()].flat();
  expect(replayed.some((entry) => JSON.stringify(entry).includes(run))).toBe(true);
  expect(textsHolding([JSON.stringify([...first.hub.held.values(), replayed])], password)).toEqual(
    [],
  );
  expect(stateHolding(password)).toEqual([]);
});

test('a successful operator apply does not clear an independent range hold', async () => {
  const op = {
    ...step('node'),
    formula: packageFormula.name,
    formulaVersion: packageFormula.version,
    id: 'packages.item:mise:node',
    inputs: { manager: 'mise', name: 'node', state: 'present', version: '18' },
  };
  const { loop: running, queue: runs } = start({
    runner: keepingRunner(() => ({
      kept: {
        formula: op.formula,
        formulaVersion: op.formulaVersion,
        kind: 'record',
        recorded: { installedByHandspike: true, item: op.inputs, versions: ['18.2'] },
      },
      status: 'completed',
    })),
  });
  await running.idle();
  const log = running.log();
  const activity = agentActivity(log);
  const hold = { candidate: '19', reason: 'mise candidate 19 is outside 18' };
  activity.observeHold(op.id, hold, '2026-12-01T00:00:00.000Z');
  const before = log.lastHold(op.id);
  const run = newRunIdentity();
  push(running, runs, run, [op]);
  await runs.idle();
  expect(log.runEntries(run)).toContainEqual(
    expect.objectContaining({
      payload: expect.objectContaining({ status: 'completed' }),
    }),
  );
  activity.observeHold(op.id, hold, '2026-12-02T00:00:00.000Z');
  expect(log.lastHold(op.id)).toEqual(before);
});

test('a pushed package reports the last observed versions and the verified installed versions, without copying the declaration', async () => {
  const declaration = { manager: 'apt', name: 'tool', state: 'present', version: 'latest' };
  const operation = {
    ...step('tool'),
    formula: packageFormula.name,
    formulaVersion: packageFormula.version,
    id: 'packages.item:apt:tool',
    inputs: declaration,
  };
  const { loop: running, queue: runs } = start({
    runner: keepingRunner((op) => ({
      kept: {
        formula: op.formula,
        formulaVersion: op.formulaVersion,
        kind: 'record',
        recorded: { installedByHandspike: true, item: declaration, versions: ['2:18.2-1'] },
      },
      status: 'completed',
    })),
  });
  await running.idle();
  running.log().append({
    kind: 'observed',
    occurredAt: '2026-12-01T00:00:01.000Z',
    payload: {
      data: {
        apt: {
          installed: true,
          interrupted: false,
          refreshedAt: null,
          rows: [
            {
              architecture: 'amd64',
              declared: true,
              held: false,
              installedByHandspike: true,
              manager: 'apt',
              name: 'tool',
              reason: 'direct',
              versions: ['2:18.1-1'],
            },
          ],
        },
        installed: false,
        otherOwner: false,
        rows: [],
        writable: false,
      },
      provider: 'packages',
      status: 'captured',
    },
  });
  const run = newRunIdentity();
  push(running, runs, run, [operation]);
  await runs.idle();
  const entries = running
    .log()
    .runEntries(run)
    .filter((entry) => entry.kind === 'operation');
  expect(entries).toMatchObject([
    { payload: { from: ['2:18.1-1'], status: 'working' } },
    { payload: { status: 'completed', to: ['2:18.2-1'] } },
  ]);
  expect(JSON.stringify(entries)).not.toContain('latest');
});

test('an incoming run waits behind an independent write, and the next due pass waits for the run and its authorization to end', async () => {
  const at = '2026-11-30T00:00:00.000Z';
  const kept = openKeptStore({ now: at, paths, platform, warn: () => {} });
  const apt = scriptedApt();
  apt.install('example', '18.1');
  apt.state.index.set('example', '18.2');
  const base = scriptedExecutor(paths.folder, apt.programs);
  const writing = Promise.withResolvers<void>();
  const allow = Promise.withResolvers<void>();
  holds.push(allow.resolve);
  const executor: RunQueueOptions['executor'] = {
    ...base,
    run: async (program, args, options) => {
      if (program === '/usr/bin/sudo' && args.includes('install')) {
        writing.resolve();
        await allow.promise;
      }
      return base.run(program, args, options);
    },
  };
  let authorization: AbortSignal | undefined;
  const started = start({
    authorize: async (baseExecutor, given, signal) => {
      authorization = signal;
      return { executor: withSudo(baseExecutor, given, signal) };
    },
    executor,
    formulas: [updateFormula, packageFormula],
    kept,
  });
  const { queue: runs, loop: checking, steps, hub } = started;
  await checking.idle();
  kept.apply(
    policyId,
    {
      formula: updateFormula.name,
      formulaVersion: updateFormula.version,
      kind: 'record',
      recorded: {
        aptElevation: 'user',
        aptPeers: [],
        intervalSeconds: 1,
        itemFormulaVersion: packageFormula.version,
        items: [
          {
            autoUpdate: true,
            manager: 'apt',
            name: 'example',
            state: 'present',
            version: '>=18 <19',
          },
        ],
      },
    },
    at,
  );
  const release = steps.hold('slow');
  try {
    const check = checking.checkInLogged(true);
    await writing.promise;
    const run = newRunIdentity();
    expect(
      runs.push({
        log: currentLog(checking),
        operations: [step('slow')],
        run,
        sudoPassword: 'one-run',
      }).status,
    ).toBe(202);
    await Promise.resolve();
    expect(authorization).toBeUndefined();
    expect(
      checking
        .log()
        .runEntries(run)
        .filter((entry) => entry.kind === 'operation'),
    ).toEqual([]);
    expect(steps.applied).toEqual([]);
    allow.resolve();
    await check;
    await expect.poll(() => steps.applied).toEqual(['slow']);
    expect(authorization?.aborted).toBe(false);
    expect(steps.heldAtProbe.get('slow')).toBeGreaterThan(0);
    expect(hub.last(currentLog(checking))).toBeGreaterThan(0);
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    apt.state.index.set('example', '18.3');
    await checking.checkInLogged(true);
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    release();
    await runs.idle();
    await checking.idle();
    expect(authorization?.aborted).toBe(true);
    expect(apt.state.packages.get('example')?.version).toBe('18.3');
  } finally {
    allow.resolve();
    release();
    await runs.idle();
    await checking.idle();
    kept.close();
  }
});

const networkStep = {
  ...step('network'),
  attended: true,
  barrier: true,
  network: 'agent' as const,
};

test('waits at an actual network change, rejects stale checks, and bypasses the barrier for a satisfied probe', async () => {
  const { loop: running, queue: runs, steps, hub } = start();
  const run = newRunIdentity();
  const release = steps.hold('network');
  push(running, runs, run, [networkStep, step('after')]);
  await expect.poll(() => steps.applied).toEqual(['network']);
  expect(
    hub.held.get(currentLog(running))?.findLast((e) => e.kind === 'run')?.payload,
  ).toMatchObject({ event: 'network', phase: 'changing' });
  const id = { operation: networkStep.id, run };
  expect(await runs.network({ ...id, action: 'check' })).toBe(false);
  release();
  await expect.poll(() => story(running.log())).toContain('run network');
  await expect
    .poll(() => hub.held.get(currentLog(running))?.findLast((e) => e.kind === 'run')?.payload)
    .toMatchObject({ phase: 'checking' });
  expect(await runs.network({ ...id, action: 'continue', run: newRunIdentity() })).toBe(false);
  expect(await runs.network({ ...id, action: 'check' })).toBe(true);
  expect(steps.applied).toEqual(['network']);
  expect(await runs.network({ ...id, action: 'continue' })).toBe(true);
  await runs.idle();
  expect(steps.applied).toEqual(['network', 'after']);
  expect(await runs.network({ ...id, action: 'continue' })).toBe(false);
  const again = newRunIdentity();
  push(running, runs, again, [networkStep, step('other')]);
  await runs.idle();
  expect(story(running.log(), again)).not.toContain('run network');
  expect(steps.applied).toEqual(['network', 'after', 'other']);
});

test('a disconnected barrier times out locally, blocks the queue and survives restart', async () => {
  const { loop: running, queue: runs, steps, hub } = start({ networkTimeoutMs: 100 });
  const run = newRunIdentity();
  const release = steps.hold('network');
  push(running, runs, run, [networkStep, step('after')]);
  await expect.poll(() => steps.applied).toEqual(['network']);
  hub.offline = true;
  release();
  await runs.idle();
  expect(story(running.log(), run)).toContain('test.step:network failed');
  expect(story(running.log(), run)).toContain('test.step:after skipped');
  expect(push(running, runs, newRunIdentity(), [step('later')]).status).toBe(409);
  expect(steps.applied).toEqual(['network']);
  controller.abort();
  await running.idle();
  running.log().close();
  controller = new AbortController();
  const restarted = start();
  await restarted.loop.idle();
  expect(push(restarted.loop, restarted.queue, newRunIdentity(), [step('new')]).status).toBe(409);
  expect(
    await restarted.queue.network({ action: 'continue', operation: networkStep.id, run }),
  ).toBe(false);
});

test.each([
  ['full passwordless sudo', true, undefined, true],
  ['full passwordless sudo, and only a hold,', true, undefined, true],
  ['a password that sudo never asked for', false, 'one-run', true],
  ['no permission', false, undefined, false],
] as const)(
  'a completed apt change with %s settles its earlier need and scheduled hold: %s',
  async (name, passwordless, sudoPassword, settles) => {
    const kept = openKeptStore({
      now: '2026-11-30T00:00:00.000Z',
      paths,
      platform,
      warn: () => {},
    });
    const apt = scriptedApt();
    apt.install('example', '18.1');
    apt.state.passwordless = passwordless;
    const change = planOperation(
      packageFormula,
      packageItem.parse({ manager: 'apt', name: 'example', state: 'present' }),
    );
    kept.packageSudo(change.id, !name.includes('only a hold'));
    // Sudo validates without asking its helper, as when the account's only rule is passwordless.
    const programs = {
      ...apt.programs,
      '/usr/bin/perl': () => ({ code: 0, stderr: '', stdout: '' }),
    };
    const started = start({
      executor: scriptedExecutor(paths.folder, programs),
      formulas: [packageFormula],
      kept,
    });
    try {
      await started.loop.idle();
      const at = '2026-11-30T00:00:00.000Z';
      agentActivity(started.loop.log()).observeHold(change.id, { reason: authorizationHold }, at);
      const run = newRunIdentity();
      started.queue.push({
        log: currentLog(started.loop),
        operations: [runOperationSchema.parse({ ...change, attended: false, barrier: false })],
        run,
        ...(sudoPassword === undefined ? {} : { sudoPassword }),
      });
      await started.queue.idle();
      expect(started.loop.log().runEntries(run)).toContainEqual(
        expect.objectContaining({ payload: expect.objectContaining({ status: 'completed' }) }),
      );
      expect(kept.packageNeeds()).toEqual(settles ? [] : [change.id]);
      const cleared = started.loop
        .log()
        .readSince(0, 100)
        .filter(({ payload }) => JSON.stringify(payload).includes('"cleared"'));
      expect(cleared).toHaveLength(settles ? 1 : 0);
    } finally {
      controller.abort();
      await started.queue.idle();
      kept.close();
    }
  },
);

test('a previously delegated upgrade stays paused offline across restart until release', async () => {
  const at = '2026-11-30T00:00:00.000Z';
  const kept = openKeptStore({ now: at, paths, platform, warn: () => {} });
  const apt = scriptedApt();
  apt.install('example', '18.1');
  const executor = scriptedExecutor(paths.folder, apt.programs);
  const settings = {
    executor,
    formulas: [updateFormula, packageFormula],
    kept,
    networkTimeoutMs: 60,
  };
  let authorized: AbortSignal | undefined;
  const first = start({
    ...settings,
    authorize: async (base, password, signal) => {
      authorized = signal;
      return { executor: withSudo(base, password, signal) };
    },
  });
  try {
    await first.loop.idle();
    kept.apply(
      policyId,
      {
        formula: updateFormula.name,
        formulaVersion: updateFormula.version,
        kind: 'record',
        recorded: {
          aptElevation: 'user',
          aptPeers: [],
          intervalSeconds: 1,
          itemFormulaVersion: packageFormula.version,
          items: [
            {
              autoUpdate: true,
              manager: 'apt',
              name: 'example',
              state: 'present',
              version: '>=18 <19',
            },
          ],
        },
      },
      at,
    );
    const run = newRunIdentity();
    const release = first.steps.hold('network');
    first.queue.push({
      log: currentLog(first.loop),
      operations: [networkStep, step('later')],
      run,
      sudoPassword: 'once',
    });
    await expect.poll(() => first.steps.applied).toContain('network');
    first.hub.offline = true;
    apt.state.index.set('example', '18.2');
    release();
    await first.queue.idle();
    expect(authorized?.aborted).toBe(true);
    await first.queue.scheduled();
    expect(apt.changesSince()).toEqual([]);
    controller.abort();
    await first.loop.idle();
    first.loop.log().close();
    controller = new AbortController();
    const second = start(settings);
    second.hub.offline = true;
    await second.loop.idle();
    await second.queue.scheduled();
    expect(apt.changesSince()).toEqual([]);
    second.hub.offline = false;
    second.loop.reportNow();
    await second.loop.idle();
    const proof = crypto.randomUUID();
    const id = { operation: networkStep.id, proof, run };
    expect(await second.queue.network({ ...id, action: 'recover' })).toBe(true);
    await second.queue.scheduled();
    expect(apt.changesSince()).toEqual([]);
    const basis = {
      action: 'release' as const,
      log: currentLog(second.loop),
      sequence: second.loop.log().lastSequence(),
    };
    expect(await second.queue.network({ ...id, ...basis, proof: crypto.randomUUID() })).toBe(false);
    expect(await second.queue.network({ ...id, ...basis })).toBe(true);
    second.hub.offline = true;
    await second.queue.scheduled();
    expect(apt.state.packages.get('example')?.version).toBe('18.2');
    expect(authorized?.aborted).toBe(true);
  } finally {
    kept.close();
  }
});

test('losing the acknowledgement to changing suspends local work before any mutation', async () => {
  const run = newRunIdentity();
  const started = start({
    runsLoop: (running) => ({
      ...running,
      untilHeld: async (id, seq) => {
        await running.untilHeld(id, seq);
        if (story(running.log()).includes('run network')) {
          throw new Error('acknowledgement lost');
        }
      },
    }),
  });
  push(started.loop, started.queue, run, [networkStep, step('later')]);
  await started.queue.idle();
  expect(started.steps.applied).toEqual([]);
  expect(started.queue.networkHeld()).toBe(true);
  expect(story(started.loop.log())).toContain('test.step:later skipped');
});

test('startup reconciles a changing entry interrupted before its hold file or first report', async () => {
  const now = '2026-12-01T00:00:00.000Z';
  const run = newRunIdentity();
  const log = openLocalLog({ now, paths, platform });
  log.append({
    kind: 'run',
    occurredAt: now,
    payload: { event: 'accepted', operations: [networkStep.id], run },
  });
  log.append({
    kind: 'operation',
    occurredAt: now,
    payload: { operation: networkStep.id, run, status: 'working' },
  });
  log.append({
    kind: 'run',
    occurredAt: now,
    payload: { event: 'network', operation: networkStep.id, phase: 'changing', run },
  });
  const started = start({ endAtStart: [...settleRunsAtStart(log, now)], log });
  await started.queue.idle();
  expect(story(log)).toContain('test.step:network failed');
  expect(started.queue.networkHeld()).toBe(true);
  expect(push(started.loop, started.queue, newRunIdentity(), [step('later')]).status).toBe(409);
});
