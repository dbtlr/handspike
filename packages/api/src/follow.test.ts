import { expect, test } from 'vite-plus/test';

import { followRun } from './follow.js';
import { newLogIdentity, newRunIdentity, nodeIdentitySchema } from './identity.js';
import type { RecordedOperation, RunRecord } from './requests.js';

const node = nodeIdentitySchema.parse('node-a');
const run = newRunIdentity();

const op = (
  id: string,
  status: RecordedOperation['status'],
  statusAt: string,
): RecordedOperation => ({
  attended: false,
  barrier: false,
  detail: status === 'failed' ? 'it broke' : undefined,
  formula: 'files.file',
  formulaVersion: 2,
  id,
  neverRan: false,
  outcomeUnknown: false,
  requires: [],
  status,
  statusAt,
  statusOccurredAt: undefined,
});

const t = (n: number) => `2026-12-07T12:00:0${String(n)}.000Z`;

const record = (operations: RecordedOperation[], more: Partial<RunRecord> = {}): RunRecord => ({
  accepted: undefined,
  endedAt: undefined,
  log: newLogIdentity(),
  node,
  operations,
  outcome: 'accepted',
  recordedAt: '2026-12-07T12:00:00.000Z',
  refusal: undefined,
  run,
  settledAt: undefined,
  ...more,
});

// A run store that answers each poll with the next record, the last one for every poll after.
const scripted = (records: RunRecord[]) => {
  let polls = 0;
  return {
    polls: () => polls,
    runs: {
      get: () => {
        const found = records[Math.min(polls, records.length - 1)];
        polls += 1;
        return found;
      },
    },
  };
};

test('each status change is reported once, in order, and the run ends when it has ended', async () => {
  const { runs } = scripted([
    record([op('a', 'pending', t(0)), op('b', 'pending', t(0))]),
    record([op('a', 'working', t(1)), op('b', 'pending', t(0))]),
    record([op('a', 'working', t(1)), op('b', 'pending', t(0))]),
    record([op('a', 'completed', t(2)), op('b', 'failed', t(2))], { endedAt: t(2) }),
  ]);
  const seen: string[] = [];
  const result = await followRun(runs, run, {
    changed: async (each) => {
      seen.push(`${each.id} ${each.status}`);
    },
    pollMs: 1,
    signal: new AbortController().signal,
  });
  expect(result.kind).toBe('ended');
  expect(seen).toEqual(['a working', 'a completed', 'b failed']);
});

test('a refused run ends the follow, with its operations skipped', async () => {
  const { runs } = scripted([
    record([op('a', 'skipped', '2026-12-07T12:00:01.000Z')], { outcome: 'refused' }),
  ]);
  const seen: string[] = [];
  const result = await followRun(runs, run, {
    changed: async (each) => {
      seen.push(`${each.id} ${each.status}`);
    },
    pollMs: 1,
    signal: new AbortController().signal,
  });
  expect(result.kind).toBe('ended');
  expect(seen).toEqual(['a skipped']);
});

test('a withdrawn run ends the follow', async () => {
  const { runs } = scripted([
    record([op('a', 'skipped', '2026-12-07T12:00:01.000Z')], { outcome: 'withdrawn' }),
  ]);
  const result = await followRun(runs, run, {
    changed: async () => {},
    pollMs: 1,
    signal: new AbortController().signal,
  });
  expect(result.kind).toBe('ended');
});

test('a lost run ends the follow when its end is recorded', async () => {
  const { runs } = scripted([
    record([op('a', 'working', '2026-12-07T12:00:01.000Z')]),
    record([op('a', 'failed', '2026-12-07T12:00:02.000Z')], {
      endedAt: '2026-12-07T12:00:02.000Z',
      outcome: 'lost',
    }),
  ]);
  const result = await followRun(runs, run, {
    changed: async () => {},
    pollMs: 1,
    signal: new AbortController().signal,
  });
  expect(result.kind).toBe('ended');
  expect(result.record.outcome).toBe('lost');
});

test('an abort stops the follower and leaves the run as it was', async () => {
  const controller = new AbortController();
  const { runs } = scripted([record([op('a', 'working', '2026-12-07T12:00:01.000Z')])]);
  const result = await followRun(runs, run, {
    changed: async () => {
      controller.abort();
    },
    pollMs: 1,
    signal: controller.signal,
  });
  expect(result.kind).toBe('stopped');
  expect(result.record.endedAt).toBeUndefined();
});

test('a reader that answers later is awaited', async () => {
  const done = record([op('a', 'completed', t(1))], { endedAt: t(1) });
  const seen: string[] = [];
  const result = await followRun({ get: async () => done }, run, {
    changed: async (each) => {
      seen.push(`${each.id} ${each.status}`);
    },
    pollMs: 1,
    signal: new AbortController().signal,
  });
  expect(result.kind).toBe('ended');
  expect(seen).toEqual(['a completed']);
});

test('a run the Hub does not hold is an error', async () => {
  await expect(
    followRun({ get: () => undefined }, run, {
      changed: async () => {},
      pollMs: 1,
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow(run);
});
