import { reportEntrySchema } from '@handspike/api/report.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { openLocalLog } from '../state/log.js';
import type { LocalLog } from '../state/log.js';
import { makeScratchState } from '../state/scratch-state.js';
import { agentActivity } from './activity.js';
import { settleRunsAtStart } from './at-start.js';

const platform = process.platform;
const now = '2026-12-15T01:00:00.000Z';
const later = '2026-12-15T02:00:00.000Z';
const subject = 'packages.item:apt:tool';
let log: LocalLog;
let restart: () => void;

beforeEach(() => {
  const paths = makeScratchState(process.getuid?.() ?? 0, platform);
  const open = () => openLocalLog({ now, paths, platform });
  log = open();
  restart = () => {
    log.close();
    log = open();
  };
});
afterEach(() => log.close());

test('only new, changed and cleared holds are logged, even across a restart', () => {
  const held = { candidate: '19', from: ['18.1'], reason: 'outside range' };
  agentActivity(log).observeHold(subject, null, now);
  for (let i = 0; i < 30; i += 1) {
    if (i === 15) {
      restart();
    }
    agentActivity(log).observeHold(subject, held, i === 0 ? now : later);
  }
  const changed = { ...held, reason: 'needs sudo' };
  const activity = agentActivity(log);
  activity.observeHold(subject, changed, later);
  activity.observeHold(subject, null, later);
  activity.observeHold(subject, null, later);
  expect(log.readSince(0, 10)).toMatchObject([
    { kind: 'activity', occurredAt: now, payload: { event: 'held', subject, ...held } },
    { occurredAt: later, payload: { event: 'hold-changed', subject, ...changed } },
    { occurredAt: later, payload: { event: 'cleared', reason: 'needs sudo', subject } },
  ]);
  for (const entry of log.readSince(0, 10)) {
    expect(reportEntrySchema.safeParse(entry).success).toBe(true);
  }
});

test('redacts before comparison and persistence and excludes undeclared inputs', () => {
  const local = agentActivity(log);
  const credential = `hs_cli_${'a'.repeat(43)}`;
  const hold = {
    candidate: credential,
    from: ['TOKEN=plaintext'],
    inputs: 'excluded',
    reason: 'API_KEY=plaintext',
  };
  const item = `packages.item:mise:${credential}`;
  local.observeHold(item, hold, now);
  local.observeHold(item, hold, later);
  local.observeHold(item, { ...hold, reason: 'API_KEY=replaced' }, later);
  local.observeHold(item, null, later);
  restart();
  const entries = log.readSince(0, 10);
  expect(entries).toHaveLength(3);
  expect(JSON.stringify(entries)).not.toMatch(/hs_cli_|plaintext|replaced|excluded/);
  expect(JSON.stringify(entries)).toContain('<redacted ');
});

test('each local start has one outcome, with interruption recorded once before replay', () => {
  const local = agentActivity(log);
  const change = { candidate: '18.2', from: ['18.1'], reason: 'approved upgrade' };
  const first = local.begin(subject, change, now);
  const failed = { event: 'failed' as const, reason: 'TOKEN=plaintext' };
  local.finish(first, failed, now);
  expect(() => local.finish(first, { event: 'completed', reason: 'verified' }, later)).toThrow();
  const second = local.begin(subject, change, now);
  local.finish(second, { event: 'completed', reason: 'verified', to: ['18.2'] }, now);
  const third = local.begin(subject, change, now);
  restart();
  expect(settleRunsAtStart(log, later)).toEqual([]);
  restart();
  expect(settleRunsAtStart(log, later)).toEqual([]);
  const entries = log.readSince(0, 10);
  expect(entries).toMatchObject([
    { payload: { event: 'started', subject, ...change }, sequence: first.sequence },
    { payload: { attempt: first.sequence, event: 'failed', subject } },
    { payload: { event: 'started' }, sequence: second.sequence },
    { payload: { attempt: second.sequence, event: 'completed', to: ['18.2'] } },
    { payload: { event: 'started' }, sequence: third.sequence },
    { occurredAt: later, payload: { attempt: third.sequence, event: 'interrupted' } },
  ]);
  expect(first.sequence).not.toBe(second.sequence);
  expect(JSON.stringify(entries)).not.toContain('plaintext');
  for (const entry of entries) {
    expect(reportEntrySchema.safeParse(entry).success).toBe(true);
  }
});

test('oversized optional version evidence and a long manager error cannot lose an outcome', () => {
  const local = agentActivity(log);
  const huge = '9'.repeat(5000);
  const start = local.begin(subject, { candidate: huge, reason: 'approved update' }, now);
  local.finish(
    start,
    {
      event: 'failed',
      reason: `verification failed\nTOKEN=plaintext\n${huge}`,
      to: [huge],
    },
    later,
  );
  restart();
  settleRunsAtStart(log, later);
  const entries = log.readSince(0, 10);
  expect(entries).toMatchObject([
    { payload: { event: 'started' } },
    { payload: { event: 'failed', reason: expect.stringContaining('verification failed') } },
  ]);
  expect(JSON.stringify(entries)).not.toContain('plaintext');
  for (const entry of entries) {
    expect(reportEntrySchema.safeParse(entry).success).toBe(true);
  }
});
