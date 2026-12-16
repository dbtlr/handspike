import { expect, test } from 'vite-plus/test';

import { latestDue } from './clock.js';

test('the first repeated minute counts once and a missing wall time does not run', () => {
  const due = (at: string, start: string, end: string) =>
    latestDue({ at: [at] }, 'America/New_York', start, end);
  expect(due('01:30', '2026-11-01T04:00:00Z', '2026-11-01T06:40:00Z')).toBe(
    '2026-11-01T05:30:00.000Z',
  );
  expect(due('02:30', '2026-03-08T05:00:00Z', '2026-03-08T10:30:00Z')).toBeUndefined();
});
test('weekdays and clock-aligned intervals exclude the installation minute', () => {
  expect(
    latestDue(
      { at: ['04:00', '12:00'], weekdays: ['fri'] },
      'UTC',
      '2026-12-01T00:00:00Z',
      '2026-12-14T09:00:00Z',
    ),
  ).toBe('2026-12-11T12:00:00.000Z');
  expect(
    latestDue(
      { everyMinutes: 15 },
      'Asia/Kathmandu',
      '2026-12-01T01:00:00Z',
      '2026-12-01T01:14:59Z',
    ),
  ).toBeUndefined();
  expect(
    latestDue(
      { everyMinutes: 60 },
      'Asia/Kathmandu',
      '2026-12-01T01:00:00Z',
      '2026-12-01T01:16:00Z',
    ),
  ).toBe('2026-12-01T01:15:00.000Z');
});
