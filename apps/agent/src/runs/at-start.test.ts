import { newRunIdentity } from '@handspike/api/identity.js';
import type { JsonValue } from '@handspike/api/json.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { interruptedDetail, settleRunsAtStart, stoppedAtStartDetail } from './at-start.js';

const platform = process.platform;
const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-01T01:00:00.000Z';

let removeScratch = (): void => {};
let log: LocalLog;

beforeEach(() => {
  const scratch = makeScratchState(process.getuid?.() ?? 0, platform);
  removeScratch = scratch.remove;
  log = openLocalLog({ now: at, paths: scratch.paths, platform });
});

afterEach(() => {
  log.close();
  removeScratch();
});

const append = (kind: 'operation' | 'run', payload: JsonValue) =>
  log.append({ kind, occurredAt: at, payload });

const accept = (operations: string[]) => {
  const run = newRunIdentity();
  append('run', { event: 'accepted', operations, run });
  return run;
};

const payloadsAfter = (sequence: number) =>
  log.readSince(sequence, 100).map((entry) => ({ kind: entry.kind, payload: entry.payload }));

test('a working operation fails as interrupted, one with no entry is skipped, and one ended keeps its status', () => {
  const run = accept(['a:1', 'b:1', 'c:1', 'd:1']);
  append('operation', { operation: 'a:1', run, status: 'working' });
  append('operation', { detail: 'done', operation: 'a:1', run, status: 'completed' });
  append('operation', { operation: 'b:1', run, status: 'working' });
  append('operation', { detail: 'no', operation: 'd:1', run, status: 'skipped' });
  const before = log.lastSequence();

  expect(settleRunsAtStart(log, later)).toEqual([run]);
  expect(payloadsAfter(before)).toEqual([
    {
      kind: 'operation',
      payload: {
        detail: interruptedDetail,
        interrupted: true,
        operation: 'b:1',
        run,
        status: 'failed',
      },
    },
    {
      kind: 'operation',
      payload: { detail: stoppedAtStartDetail, operation: 'c:1', run, status: 'skipped' },
    },
  ]);
  expect(log.readSince(before, 100).every((entry) => entry.occurredAt === later)).toBe(true);
  // The run's `ended` entry is the caller's, after the capture at start.
  expect(log.unendedRuns()).toEqual([run]);
});

test('every run accepted and not ended is settled, in the order accepted; ended and withdrawn ones are not', () => {
  const first = accept(['a:1']);
  const done = accept(['b:1']);
  append('operation', { operation: 'b:1', run: done, status: 'working' });
  append('operation', { detail: 'ok', operation: 'b:1', run: done, status: 'completed' });
  append('run', { event: 'ended', run: done });
  append('run', { event: 'withdrawn', run: newRunIdentity() });
  const second = accept(['c:1']);
  const before = log.lastSequence();

  expect(settleRunsAtStart(log, later)).toEqual([first, second]);
  expect(
    payloadsAfter(before).map(({ payload }) => (payload as { operation: string }).operation),
  ).toEqual(['a:1', 'c:1']);
});

test('a log with no run held logs nothing', () => {
  append('run', { event: 'withdrawn', run: newRunIdentity() });
  expect(settleRunsAtStart(log, later)).toEqual([]);
  expect(log.lastSequence()).toBe(1);
});
