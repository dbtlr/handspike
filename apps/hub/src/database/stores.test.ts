import { Database } from 'bun:sqlite';

import type { JsonValue } from '@handspike/api/json.js';
import { migrate } from '@handspike/service/migrations.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { migrations } from './migrations.js';
import {
  nodeStateStore,
  ObservedInFutureError,
  stateShiftLog,
  StateShiftConflictError,
} from './stores.js';
import type { NodeState, StateShift } from './stores.js';

let database: Database;

beforeEach(() => {
  database = new Database(':memory:', { strict: true });
  migrate(database, migrations);
});

afterEach(() => {
  database.close();
});

const describe = (value: unknown): string =>
  typeof value === 'object' && value !== null ? value.constructor.name : typeof value;

const t = (offsetMs: number): string =>
  new Date(Date.UTC(2026, 10, 30, 12) + offsetMs).toISOString();

const state = (observedAt: string, value: Record<string, JsonValue> = { a: 1 }): NodeState => ({
  node: 'node-a',
  observedAt,
  state: value,
});

test('put records a first state, and get returns it with its recorded time', () => {
  const store = nodeStateStore(database);
  expect(store.put(state(t(0)), t(10))).toBe('recorded');
  expect(store.get('node-a')).toEqual({ ...state(t(0)), recordedAt: t(10) });
  expect(store.get('node-b')).toBeUndefined();
});

test('a newer observation replaces the state', () => {
  const store = nodeStateStore(database);
  store.put(state(t(0), { a: 1 }), t(10));
  expect(store.put(state(t(5), { a: 2 }), t(20))).toBe('recorded');
  expect(store.get('node-a')).toEqual({ ...state(t(5), { a: 2 }), recordedAt: t(20) });
});

test('the same state at the same instant, keys in another order, is already recorded', () => {
  const store = nodeStateStore(database);
  store.put(state(t(0), { a: 1, b: { c: [1, 2], d: null } }), t(10));
  const reordered = JSON.parse('{"b":{"d":null,"c":[1,2]},"a":1}') as Record<string, JsonValue>;
  expect(store.put(state(t(0), reordered), t(99))).toBe('already-recorded');
  expect(store.get('node-a')?.recordedAt).toBe(t(10));
});

test('an array in another order is a different state', () => {
  const store = nodeStateStore(database);
  store.put(state(t(0), { a: [1, 2] }), t(10));
  expect(store.put(state(t(0), { a: [2, 1] }), t(11))).toBe('stale');
});

test('an older observation is stale and changes nothing', () => {
  const store = nodeStateStore(database);
  store.put(state(t(10), { a: 2 }), t(20));
  expect(store.put(state(t(0), { a: 1 }), t(30))).toBe('stale');
  expect(store.get('node-a')).toEqual({ ...state(t(10), { a: 2 }), recordedAt: t(20) });
});

test('a different state at the same instant is stale and changes nothing', () => {
  const store = nodeStateStore(database);
  store.put(state(t(0), { a: 1 }), t(10));
  expect(store.put(state(t(0), { a: 2 }), t(20))).toBe('stale');
  expect(store.get('node-a')?.state).toEqual({ a: 1 });
});

// The allowed clock skew is five minutes.
const fiveMinutes = 300_000;

test('an observation beyond the allowed skew throws and changes nothing', () => {
  const store = nodeStateStore(database);
  expect(() => store.put(state(t(fiveMinutes + 1)), t(0))).toThrow(ObservedInFutureError);
  expect(store.get('node-a')).toBeUndefined();
});

test('an observation exactly the skew ahead is accepted', () => {
  const store = nodeStateStore(database);
  expect(store.put(state(t(fiveMinutes)), t(0))).toBe('recorded');
});

test('a time not in toISOString form is refused', () => {
  const store = nodeStateStore(database);
  for (const bad of [
    '2026-11-30T12:00:00Z',
    '2026-11-30T12:00:00.000+00:00',
    '2026-11-30 12:00:00.000',
    '2026-02-31T12:00:00.000Z',
    'now',
    '',
  ]) {
    expect(() => store.put(state(bad), t(0)), bad).toThrow();
    expect(() => store.put(state(t(0)), bad), bad).toThrow();
  }
  expect(store.get('node-a')).toBeUndefined();
});

// Inserts a Node state row with raw SQL, past the store's own checks.
const insertNodeState = (value: string, observedAt: string) =>
  database.run('INSERT INTO node_state VALUES (?, ?, ?, ?)', ['node-a', value, observedAt, t(0)]);

test('the time columns refuse at the SQL level any text but the toISOString form', () => {
  for (const bad of [
    'garbage',
    '2026-02-31T12:00:00.000Z',
    '2000-01-01T24:00:00.000Z',
    '2026-11-30T12:00:00Z',
  ]) {
    expect(() => insertNodeState('{}', bad), bad).toThrow('CHECK');
  }
  insertNodeState('{}', t(0));
});

test('node state at the SQL level must be a JSON object', () => {
  for (const bad of ['[1]', '"a"', '1', 'null', 'not json']) {
    expect(() => insertNodeState(bad, t(0)), bad).toThrow('CHECK');
  }
  insertNodeState('{}', t(0));
});

test('a value JSON cannot carry exactly is a TypeError', () => {
  const store = nodeStateStore(database);
  class Thing {
    x = 1;
  }
  for (const bad of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    undefined,
    () => 1,
    new Thing(),
    new Date(),
    { nested: [Number.NaN] },
    -0,
  ]) {
    expect(() => store.put(state(t(0), { v: bad as JsonValue }), t(1)), describe(bad)).toThrow(
      TypeError,
    );
  }
  expect(store.get('node-a')).toBeUndefined();
});

const shift = (overrides: Partial<StateShift> = {}): StateShift => ({
  kind: 'changed',
  log: 'log-1',
  node: 'node-a',
  occurredAt: t(0),
  payload: { a: 1, b: 2 },
  sequence: 1,
  ...overrides,
});

test('append records an entry, and list returns it with its recorded time', () => {
  const log = stateShiftLog(database);
  expect(log.append(shift(), t(10))).toBe('recorded');
  expect(log.list('node-a')).toEqual([{ ...shift(), recordedAt: t(10) }]);
  expect(log.list('node-b')).toEqual([]);
});

test('a replay with reordered payload keys is already recorded and keeps the first recorded time', () => {
  const log = stateShiftLog(database);
  log.append(shift(), t(10));
  expect(log.append(shift({ payload: JSON.parse('{"b":2,"a":1}') as JsonValue }), t(99))).toBe(
    'already-recorded',
  );
  expect(log.list('node-a')).toHaveLength(1);
  expect(log.list('node-a')[0]?.recordedAt).toBe(t(10));
});

test('a different entry under a held key is a conflict and changes nothing', () => {
  const log = stateShiftLog(database);
  log.append(shift(), t(10));
  for (const other of [
    shift({ payload: { a: 2 } }),
    shift({ kind: 'other' }),
    shift({ occurredAt: t(1) }),
  ]) {
    expect(() => log.append(other, t(20))).toThrow(StateShiftConflictError);
  }
  expect(log.list('node-a')).toEqual([{ ...shift(), recordedAt: t(10) }]);
});

test('append refuses a bad time or a value JSON cannot carry, and a bad sequence', () => {
  const log = stateShiftLog(database);
  expect(() => log.append(shift({ occurredAt: '2026-11-30T12:00:00Z' }), t(0))).toThrow();
  expect(() => log.append(shift(), 'yesterday')).toThrow();
  expect(() => log.append(shift({ payload: Number.NaN }), t(0))).toThrow(TypeError);
  expect(() =>
    log.append(shift({ payload: { a: undefined as unknown as JsonValue } }), t(0)),
  ).toThrow(TypeError);
  expect(() => log.append(shift({ sequence: 0 }), t(0))).toThrow();
  expect(log.list('node-a')).toEqual([]);
});

test('list orders an out-of-order replay by the log first heard of, then sequence', () => {
  const log = stateShiftLog(database);
  log.append(shift({ log: 'log-2', sequence: 2 }), t(10));
  log.append(shift({ log: 'log-1', sequence: 2 }), t(20));
  log.append(shift({ log: 'log-2', sequence: 1 }), t(30));
  log.append(shift({ log: 'log-1', sequence: 1 }), t(40));
  expect(log.list('node-a').map((entry) => `${entry.log}:${entry.sequence}`)).toEqual([
    'log-2:1',
    'log-2:2',
    'log-1:1',
    'log-1:2',
  ]);
});

test('arrival does not depend on the Hub clock stepping back', () => {
  const log = stateShiftLog(database);
  log.append(shift({ log: 'log-1' }), t(100));
  log.append(shift({ log: 'log-2' }), t(0));
  expect(log.list('node-a').map((entry) => entry.log)).toEqual(['log-1', 'log-2']);
});

test('an entry kept for another Node does not appear', () => {
  const log = stateShiftLog(database);
  log.append(shift({ node: 'node-b' }), t(0));
  expect(log.list('node-a')).toEqual([]);
});

test('the log refuses REPLACE, UPDATE, and DELETE at the SQL level', () => {
  const log = stateShiftLog(database);
  log.append(shift(), t(10));
  const row = ['node-a', 'log-1', 1, t(0), t(10), 'changed', '{"a":9}', 5];
  expect(() =>
    database.run(
      'INSERT OR REPLACE INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      row,
    ),
  ).toThrow('append-only');
  expect(() => database.run("UPDATE state_shift SET kind = 'x'")).toThrow('append-only');
  expect(() => database.run('DELETE FROM state_shift')).toThrow('append-only');
  expect(log.list('node-a')).toEqual([{ ...shift(), recordedAt: t(10) }]);
});

test('the log refuses a REPLACE under a new key with an arrival already held', () => {
  const log = stateShiftLog(database);
  log.append(shift(), t(10));
  expect(() =>
    database.run(
      'INSERT OR REPLACE INTO state_shift (node, log, sequence, occurred_at, recorded_at, kind, payload, arrival) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ['node-a', 'log-1', 2, t(0), t(10), 'changed', '{}', 1],
    ),
  ).toThrow('append-only');
  expect(log.list('node-a')).toEqual([{ ...shift(), recordedAt: t(10) }]);
});
