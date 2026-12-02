import type { CaptureOutcome } from '@handspike/engine/capture/types.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { logChanges, nodeHost } from './capture.js';

const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-01T00:15:00.000Z';
let removeScratch = (): void => {};
let log: LocalLog;

beforeEach(() => {
  const { paths, remove } = makeScratchState(process.getuid?.() ?? 0, process.platform);
  removeScratch = remove;
  log = openLocalLog({ now: at, paths, platform: process.platform });
});

afterEach(() => {
  log.close();
  removeScratch();
});

const outcomes: CaptureOutcome[] = [
  {
    data: { name: 'node-a', tools: ['git', 'mise'] },
    provider: 'shell',
    status: 'captured',
    summary: 'zsh',
  },
  { provider: 'brew', status: 'absent', summary: 'brew is not installed' },
  { provider: 'apps', status: 'skipped', summary: 'does not apply to debian' },
  { provider: 'git', status: 'failed', summary: 'git config failed' },
];

test('a new log records every provider, each as one observed entry holding its whole outcome', () => {
  const appended = logChanges({ log, occurredAt: at, outcomes });
  expect(appended.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
  expect(
    log.readSince(0, 10).map(({ kind, occurredAt, payload }) => ({ kind, occurredAt, payload })),
  ).toEqual(outcomes.map((payload) => ({ kind: 'observed', occurredAt: at, payload })));
});

test('an unchanged capture appends nothing, whatever order its keys come in', () => {
  logChanges({ log, occurredAt: at, outcomes });
  const reordered: CaptureOutcome[] = outcomes.map((outcome) =>
    outcome.status === 'captured'
      ? {
          data: { name: 'node-a', tools: ['git', 'mise'] },
          provider: outcome.provider,
          status: outcome.status,
          summary: outcome.summary,
        }
      : outcome,
  );
  expect(logChanges({ log, occurredAt: later, outcomes: reordered })).toEqual([]);
  expect(log.lastSequence()).toBe(4);
});

test('a changed provider appends exactly one entry, with its new outcome', () => {
  logChanges({ log, occurredAt: at, outcomes });
  const changed: CaptureOutcome = {
    data: { version: '4.4' },
    provider: 'brew',
    status: 'captured',
    summary: 'brew 4.4',
  };
  const appended = logChanges({
    log,
    occurredAt: later,
    outcomes: outcomes.map((outcome) => (outcome.provider === 'brew' ? changed : outcome)),
  });
  expect(appended).toEqual([
    expect.objectContaining({ kind: 'observed', occurredAt: later, payload: changed, sequence: 5 }),
  ]);
  expect(log.lastSequence()).toBe(5);
});

test('a value JSON drops, such as an undefined field, is dropped as JSON drops it', () => {
  const outcome: CaptureOutcome = {
    data: { kept: 1, missing: undefined },
    provider: 'mise',
    status: 'captured',
    summary: 'mise',
  };
  logChanges({ log, occurredAt: at, outcomes: [outcome] });
  expect(log.entryAt(1)?.payload).toEqual({
    data: { kept: 1 },
    provider: 'mise',
    status: 'captured',
    summary: 'mise',
  });
  expect(logChanges({ log, occurredAt: later, outcomes: [outcome] })).toEqual([]);
});

test('a result too large for one entry is logged once as failed, naming its size and the limit', () => {
  // The result's canonical JSON is 1,100,080 bytes: the blob and 80 bytes around it.
  const big: CaptureOutcome = {
    data: { blob: 'x'.repeat(1_100_000) },
    provider: 'workspaces',
    status: 'captured',
    summary: 'big',
  };
  const failed = {
    provider: 'workspaces',
    status: 'failed',
    summary:
      'The result is 1100080 bytes, over the 1048576 bytes one log entry carries, so it is not logged.',
  };
  expect(logChanges({ log, occurredAt: at, outcomes: [big] })).toEqual([
    expect.objectContaining({ payload: failed, sequence: 1 }),
  ]);
  expect(logChanges({ log, occurredAt: later, outcomes: [big] })).toEqual([]);
  expect(log.lastSequence()).toBe(1);
});

test('the Node is described by its name and its platform, with nothing the layers would add', () => {
  expect(nodeHost('node-a', 'darwin')).toEqual({
    access: 'admin',
    harnesses: [],
    lifecycle: 'long-lived',
    name: 'node-a',
    os: 'darwin',
    roles: [],
    tags: [],
  });
  expect(nodeHost('node-b', 'linux').os).toBe('debian');
});
