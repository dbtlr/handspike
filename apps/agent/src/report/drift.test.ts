import { driftSnapshotSchema, maxDriftDetailLength, maxDriftThings } from '@handspike/api/drift.js';
import { createLocalExecutor } from '@handspike/engine/executor/local.js';
import type { KeptThing, Rechecked } from '@handspike/engine/formula/drift.js';
import type { Formula } from '@handspike/engine/formula/formula.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import type { AgentStatePaths } from '../state/folder.js';
import { openKeptStore } from '../state/kept.js';
import type { KeptStore } from '../state/kept.js';
import { makeScratchState } from '../state/scratch-state.js';
import { driftPass } from './drift.js';
import type { DriftPassOptions } from './drift.js';

const platform = process.platform;
const keptAt = '2026-12-01T00:00:00.000Z';

let paths: AgentStatePaths;
let store: KeptStore;

beforeEach(() => {
  paths = makeScratchState(process.getuid?.() ?? 0, platform);
  store = openKeptStore({ now: keptAt, paths, platform, warn: () => {} });
});

afterEach(() => {
  store.close();
});

const formulasAt = (version: number): ReadonlyMap<string, Formula> =>
  new Map([['test.step', { name: 'test.step', version } as Formula]]);

const keep = (name: string, formulaVersion = 1): void => {
  store.apply(
    `test.step:${name}`,
    { formula: 'test.step', formulaVersion, kind: 'record', recorded: { name } },
    keptAt,
  );
};

// A re-check that gives each thing the outcome `outcomes` names for it, or `holds`, and records
// what it was given.
function recheckWith(outcomes: Record<string, Rechecked['outcome']> = {}) {
  const given: KeptThing[][] = [];
  const recheck: DriftPassOptions['recheck'] = async (_formulas, _executor, kept) => {
    given.push([...kept]);
    return kept.map(({ thing, unchecked }) => ({
      detail: unchecked ?? `${thing} as found`,
      outcome: unchecked === undefined ? (outcomes[thing] ?? 'holds') : 'unchecked',
      thing,
    }));
  };
  return { given, recheck };
}

// The formulas handspike retired, in these tests: `old.step` alone.
const retiredOld: ReadonlyMap<string, string> = new Map([['old.step', 'the core retired it']]);

// Keeps a thing that `old.step`, a retired formula, reached.
const keepOld = (name: string): void => {
  store.apply(
    `old.step:${name}`,
    { formula: 'old.step', formulaVersion: 3, kind: 'record', recorded: { name } },
    keptAt,
  );
};

// The pass at each of the given times, one per call.
function passOf(
  recheck: DriftPassOptions['recheck'],
  formulas = formulasAt(1),
  retired = retiredOld,
) {
  const times = [
    '2026-12-01T01:00:00.000Z',
    '2026-12-01T02:00:00.000Z',
    '2026-12-01T03:00:00.000Z',
  ];
  return async (signal = new AbortController().signal) =>
    driftPass(
      {
        clock: () => new Date(times.shift()!),
        executor: createLocalExecutor(paths.folder, async () => undefined),
        formulas,
        recheck,
        retired,
        store,
      },
      signal,
    );
}

test('when everything kept holds, the snapshot names nothing', async () => {
  keep('a');
  const snapshot = await passOf(recheckWith().recheck)();
  expect(snapshot).toEqual({
    checkedAt: '2026-12-01T01:00:00.000Z',
    omitted: 0,
    retired: { omitted: 0, things: [] },
    things: [],
  });
});

test('each thing that does not hold is named with its formula, version, outcome, and detail', async () => {
  keep('a');
  keep('b', 1);
  const snapshot = await passOf(recheckWith({ 'test.step:b': 'drifted' }).recheck)();
  expect(snapshot.things).toEqual([
    {
      detail: 'test.step:b as found',
      formula: 'test.step',
      formulaVersion: 1,
      outcome: 'drifted',
      since: '2026-12-01T01:00:00.000Z',
      thing: 'test.step:b',
    },
  ]);
});

test('a thing whose formula version is no longer held becomes a marker, which holding it again does not undo', async () => {
  keep('a', 1);
  const { given, recheck } = recheckWith();
  const snapshot = await passOf(recheck, formulasAt(2))();
  const reason = 'test.step version 1 is no longer held';
  expect(given[0]).toEqual([
    {
      formula: 'test.step',
      formulaVersion: 1,
      recorded: null,
      thing: 'test.step:a',
      unchecked: reason,
    },
  ]);
  expect(
    snapshot.things.map(({ detail, outcome, reason: why }) => ({ detail, outcome, reason: why })),
  ).toEqual([{ detail: reason, outcome: 'unchecked', reason: 'formula-version-lost' }]);
  await passOf(recheck, formulasAt(1))();
  expect(given[1]?.[0]?.recorded).toBeNull();
  keep('a', 1);
  await passOf(recheck, formulasAt(1))();
  expect(given[2]?.[0]?.recorded).toEqual({ name: 'a' });
});

test('a marker for a refused recorded form carries no reason the Hub plans from', async () => {
  store.apply(
    'test.step:a',
    {
      formula: 'test.step',
      formulaVersion: 1,
      kind: 'refused',
      reason: 'its inputs hold a secret',
    },
    keptAt,
  );
  const snapshot = await passOf(recheckWith().recheck)();
  expect(snapshot.things).toHaveLength(1);
  expect(snapshot.things[0]?.outcome).toBe('unchecked');
  expect(snapshot.things[0]).not.toHaveProperty('reason');
});

test('a thing whose formula is unknown, held at no version and not retired, becomes a lost-version marker', async () => {
  keep('a', 1);
  const { given, recheck } = recheckWith();
  const snapshot = await passOf(recheck, new Map())();
  expect(given[0]?.[0]?.unchecked).toBe('test.step version 1 is no longer held');
  expect(snapshot.things).toEqual([
    expect.objectContaining({ reason: 'formula-version-lost', thing: 'test.step:a' }),
  ]);
  expect(snapshot.retired).toEqual({ omitted: 0, things: [] });
  expect(store.all()[0]).not.toHaveProperty('formulaRetiredAt');
});

test('a thing whose formula was retired is not checked again, keeps its record, and is named as retired, not drift', async () => {
  keep('a');
  keepOld('jq');
  const { given, recheck } = recheckWith();
  const pass = passOf(recheck);
  const first = await pass();
  expect(given[0]?.map(({ thing }) => thing)).toEqual(['test.step:a']);
  expect(first.things).toEqual([]);
  const retired = {
    formula: 'old.step',
    formulaVersion: 3,
    since: '2026-12-01T01:00:00.000Z',
    thing: 'old.step:jq',
  };
  expect(first.retired).toEqual({ omitted: 0, things: [retired] });
  expect(store.all().find(({ thing }) => thing === 'old.step:jq')).toMatchObject({
    formulaRetiredAt: retired.since,
    recorded: { name: 'jq' },
  });
  // A later pass names it again, from when it was first found, and still does not check it.
  const second = await pass();
  expect(given[1]?.map(({ thing }) => thing)).toEqual(['test.step:a']);
  expect(second.retired).toEqual({ omitted: 0, things: [retired] });
});

test('a lost-version marker an earlier pass kept for a retired formula is retired too, leaving drift', async () => {
  keepOld('jq');
  store.toMarker('old.step:jq', keptAt, 'old.step version 3 is no longer held');
  const snapshot = await passOf(recheckWith().recheck)();
  expect(snapshot.things).toEqual([]);
  expect(snapshot.retired?.things.map(({ thing }) => thing)).toEqual(['old.step:jq']);
});

test('retired things never crowd drift out of the bound, and are bounded on their own', async () => {
  for (let index = 0; index < maxDriftThings + 2; index += 1) {
    keepOld(`r${String(index).padStart(4, '0')}`);
  }
  keep('z');
  const snapshot = await passOf(recheckWith({ 'test.step:z': 'drifted' }).recheck)();
  expect(snapshot.things.map(({ thing }) => thing)).toEqual(['test.step:z']);
  expect(snapshot.omitted).toBe(0);
  expect(snapshot.retired?.things).toHaveLength(maxDriftThings);
  expect(snapshot.retired?.things[0]?.thing).toBe('old.step:r0000');
  expect(snapshot.retired?.omitted).toBe(2);
  expect(driftSnapshotSchema.safeParse(snapshot).success).toBe(true);
});

test('a pass aborted before its re-check finds no formula retired', async () => {
  keepOld('jq');
  const controller = new AbortController();
  const recheck: DriftPassOptions['recheck'] = async () => {
    controller.abort(new Error('the bound passed'));
    return [];
  };
  await expect(passOf(recheck)(controller.signal)).rejects.toThrow('the bound passed');
  expect(store.all()[0]).not.toHaveProperty('formulaRetiredAt');
});

test('the time first seen is kept while the outcome stays, taken again when it changes, and cleared when it holds', async () => {
  keep('a');
  const outcomes: Record<string, Rechecked['outcome']> = { 'test.step:a': 'drifted' };
  const pass = passOf(recheckWith(outcomes).recheck);
  expect((await pass()).things[0]?.since).toBe('2026-12-01T01:00:00.000Z');
  expect((await pass()).things[0]?.since).toBe('2026-12-01T01:00:00.000Z');
  outcomes['test.step:a'] = 'unrecognized';
  expect((await pass()).things[0]?.since).toBe('2026-12-01T03:00:00.000Z');
  outcomes['test.step:a'] = 'holds';
  await passOf(recheckWith(outcomes).recheck)();
  expect(store.all()[0]?.drift).toBeUndefined();
  outcomes['test.step:a'] = 'unrecognized';
  expect((await passOf(recheckWith(outcomes).recheck)()).things[0]?.since).toBe(
    '2026-12-01T01:00:00.000Z',
  );
});

test('the snapshot names at most the bound, ordered by thing, and counts the rest as omitted', async () => {
  const count = maxDriftThings + 3;
  const names = Array.from(
    { length: count },
    (_unused, index) => `t${String(count - index).padStart(4, '0')}`,
  );
  const outcomes: Record<string, Rechecked['outcome']> = {};
  for (const name of names) {
    keep(name);
    outcomes[`test.step:${name}`] = 'drifted';
  }
  keep('holding');
  const snapshot = await passOf(recheckWith(outcomes).recheck)();
  expect(snapshot.omitted).toBe(3);
  expect(snapshot.things).toHaveLength(maxDriftThings);
  const things = snapshot.things.map(({ thing }) => thing);
  expect(things[0]).toBe('test.step:t0001');
  expect(things.at(-1)).toBe(`test.step:t${String(maxDriftThings).padStart(4, '0')}`);
  expect(driftSnapshotSchema.safeParse(snapshot).success).toBe(true);
});

test('things whose formula version is no longer held come first, so the bound never cuts one for other drift', async () => {
  const outcomes: Record<string, Rechecked['outcome']> = {};
  for (let index = 0; index < maxDriftThings; index += 1) {
    const name = `a${String(index).padStart(4, '0')}`;
    keep(name, 2);
    outcomes[`test.step:${name}`] = 'drifted';
  }
  keep('z-lost', 1);
  const snapshot = await passOf(recheckWith(outcomes).recheck, formulasAt(2))();
  expect(snapshot.omitted).toBe(1);
  expect(snapshot.things[0]).toMatchObject({
    reason: 'formula-version-lost',
    thing: 'test.step:z-lost',
  });
});

test('the re-check cuts each detail to what a report takes', async () => {
  keep('a');
  const lengths: number[] = [];
  const recheck: DriftPassOptions['recheck'] = async (_formulas, _executor, kept, options) => {
    lengths.push(options.detailLength);
    return kept.map(({ thing }) => ({ detail: 'changed', outcome: 'drifted', thing }));
  };
  await passOf(recheck)();
  expect(lengths).toEqual([maxDriftDetailLength]);
});

test('a pass aborted before its re-check returns records no outcome', async () => {
  keep('a');
  const stop = new AbortController();
  const recheck: DriftPassOptions['recheck'] = async (_formulas, _executor, kept) => {
    stop.abort(new Error('passed its bound'));
    return kept.map(({ thing }) => ({ detail: 'gone', outcome: 'drifted', thing }));
  };
  await expect(passOf(recheck)(stop.signal)).rejects.toThrow('passed its bound');
  expect(store.all()[0]?.drift).toBeUndefined();
});
