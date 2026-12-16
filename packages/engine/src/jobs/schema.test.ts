import { expect, test } from 'vite-plus/test';

import { jobDocument, occurrenceSchema } from './schema.js';

const sync = { command: '/bin/sync', log: '~/sync.log', schedule: { everyMinutes: 15 } };
test('defaults to managed session, preserving literal arguments and rejecting ambiguous schedules', () => {
  expect(jobDocument.parse({ sync })).toEqual({
    sync: { ...sync, args: [], availability: 'session', catchUp: false },
  });
  for (const extra of [
    { command: 'sync' },
    { account: 'root' },
    { log: '~/../out' },
    { schedule: { everyMinutes: 7 } },
    { schedule: { at: ['02:00', '02:00'] } },
    { schedule: { at: ['11:00'], everyMinutes: 30 } },
    { schedule: { at: ['24:00'] } },
    { args: ['a\0b'] },
  ]) {
    expect(jobDocument.safeParse({ sync: { ...sync, ...extra } }).success).toBe(false);
  }
});
test('an overlap has no start, command output or free-form reason', () => {
  const skip = {
    name: 'sync',
    installation: 'abc',
    scheduledAt: '2026-12-16T01:00:00.000Z',
    event: 'overlap',
  };
  expect(occurrenceSchema.parse(skip)).toEqual(skip);
  for (const extra of [
    { startedAt: skip.scheduledAt },
    { output: 'private' },
    { reason: 'private' },
  ]) {
    expect(occurrenceSchema.safeParse({ ...skip, ...extra }).success).toBe(false);
  }
});
