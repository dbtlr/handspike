import { expect, test } from 'vite-plus/test';

import { afterReset, differencesOf, ownerOf } from './owner.js';
import type { Observed } from './plan.js';
import type { Held, Owner } from './record.js';

const key = { device: 'laptop', login: null, state: 'managed' } as const;
const held: Held = { constructor: { a: key }, dev: { a: key }, ops: {} };
const seen = (uid: number, home: string): Observed => ({
  file: null,
  home,
  loose: [],
  mode: null,
  remoteLogin: null,
  uid,
});
const blocked = { blocked: 'It cannot be read.' };
const observed: Record<string, Observed> = {
  constructor: seen(1003, '/home/constructor'),
  dev: seen(1001, '/home/dev'),
  ops: seen(1000, '/home/ops'),
};
const none: Owner = { accounts: {}, hostKey: null };
const found = { hostKey: 'SHA256:a', observed };
const owner = ownerOf(held, found, none);

test('the owner covers the machine and each account with keys on record', () => {
  expect(owner).toEqual({
    accounts: {
      constructor: { home: '/home/constructor', uid: 1003 },
      dev: { home: '/home/dev', uid: 1001 },
    },
    hostKey: 'SHA256:a',
  });
  expect(ownerOf({ dev: {} }, found, owner)).toEqual(none);
});

test('the same machine and accounts differ in nothing', () => {
  expect(differencesOf(held, owner, found)).toEqual([]);
});

test('each value that changed is a difference, with what was on record and what was found', () => {
  const now = {
    hostKey: 'SHA256:b',
    observed: { ...observed, dev: seen(2001, '/srv/dev'), ops: seen(2000, '/srv/ops') },
  };
  expect(differencesOf(held, owner, now)).toEqual([
    { account: null, found: 'SHA256:b', recorded: 'SHA256:a', value: 'host key' },
    { account: 'dev', found: '2001', recorded: '1001', value: 'user ID' },
    { account: 'dev', found: '/srv/dev', recorded: '/home/dev', value: 'home directory' },
  ]);
});

test('a value that was never saved is a difference, also for an account named constructor', () => {
  expect(
    differencesOf({ constructor: { a: key } }, none, found).map(({ account, recorded, value }) => [
      account,
      value,
      recorded,
    ]),
  ).toEqual([
    [null, 'host key', null],
    ['constructor', 'user ID', null],
    ['constructor', 'home directory', null],
  ]);
});

test('without keys on record there is nothing to compare', () => {
  expect(differencesOf({ dev: {} }, owner, { ...found, hostKey: 'SHA256:b' })).toEqual([]);
});

test('a blocked account is not compared, and keeps its owner under a new host key', () => {
  const now = { hostKey: 'SHA256:b', observed: { ...observed, dev: blocked } };
  expect(differencesOf(held, owner, now).map(({ value }) => value)).toEqual(['host key']);
  expect(ownerOf(held, now, owner)).toEqual({ ...owner, hostKey: 'SHA256:b' });
});

test('a reset clears the accounts that differ, or all of them when the host key does', () => {
  const now = { ...found, observed: { ...observed, dev: seen(2001, '/home/dev') } };
  expect(afterReset(held, differencesOf(held, owner, now))).toEqual({
    constructor: { a: key },
    ops: {},
  });
  const moved = { ...found, hostKey: 'SHA256:b' };
  expect(afterReset(held, differencesOf(held, owner, moved))).toEqual({});
});
