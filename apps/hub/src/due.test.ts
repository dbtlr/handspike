import { expect, test } from 'vite-plus/test';

import { dueTimes } from './due.js';

const timeZone = 'America/New_York';
const at = (iso: string) => Date.parse(iso);
const due = (timing: { daily?: string; every?: string }, after: string, through: string) =>
  dueTimes({ timeZone, ...timing }, at(after), at(through)).map((ms) =>
    new Date(ms).toISOString().slice(0, 16),
  );

test('a daily time follows the named zone and excludes the time already handled', () => {
  expect(due({ daily: '06:30' }, '2027-01-10T11:30:00Z', '2027-01-12T11:30:00Z')).toEqual([
    '2027-01-11T11:30',
    '2027-01-12T11:30',
  ]);
  expect(due({ daily: '06:30' }, '2027-07-01T00:00:00Z', '2027-07-02T00:00:00Z')).toEqual([
    '2027-07-01T10:30',
  ]);
});

test('intervals count from local midnight, whenever the Hub started', () => {
  expect(due({ every: '6h' }, '2027-01-10T13:12:00Z', '2027-01-11T11:00:00Z')).toEqual([
    '2027-01-10T17:00',
    '2027-01-10T23:00',
    '2027-01-11T05:00',
    '2027-01-11T11:00',
  ]);
  expect(due({ every: '30m' }, '2027-01-10T13:12:00Z', '2027-01-10T14:00:00Z')).toEqual([
    '2027-01-10T13:30',
    '2027-01-10T14:00',
  ]);
});

test('a skipped local time is due once, at the first valid minute after the gap', () => {
  const [from, to] = ['2027-03-14T05:30:00Z', '2027-03-14T08:30:00Z'];
  expect(due({ daily: '02:30' }, from, to)).toEqual(['2027-03-14T07:00']);
  expect(due({ every: '1h' }, from, to)).toEqual([
    '2027-03-14T06:00',
    '2027-03-14T07:00',
    '2027-03-14T08:00',
  ]);
  expect(due({ every: '30m' }, '2027-03-14T06:30:00Z', '2027-03-14T07:30:00Z')).toEqual([
    '2027-03-14T07:00',
    '2027-03-14T07:30',
  ]);
});

test('a repeated local time is due once for a daily schedule and twice for an interval', () => {
  const [from, to] = ['2027-11-07T04:30:00Z', '2027-11-07T07:30:00Z'];
  expect(due({ daily: '01:30' }, from, to)).toEqual(['2027-11-07T05:30']);
  expect(due({ every: '1h' }, from, to)).toEqual([
    '2027-11-07T05:00',
    '2027-11-07T06:00',
    '2027-11-07T07:00',
  ]);
});

test('a zone that skips local midnight still runs its midnight slot', () => {
  const beirut = dueTimes(
    { every: '6h', timeZone: 'Asia/Beirut' },
    at('2027-03-27T16:00:00Z'),
    at('2027-03-28T04:00:00Z'),
  );
  expect(beirut.map((ms) => new Date(ms).toISOString().slice(0, 16))).toEqual([
    '2027-03-27T22:00',
    '2027-03-28T03:00',
  ]);
});
