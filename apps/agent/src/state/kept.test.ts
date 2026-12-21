import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import type { AgentStatePaths } from './folder.js';
import { keptMigrations } from './kept-migrations.js';
import { openKeptStore } from './kept.js';
import type { KeptStore } from './kept.js';
import { moveAsideForConflict, openLocalLog } from './log.js';
import { makeScratchState } from './scratch-state.js';

const platform = process.platform;
const at = '2026-12-01T00:00:00.000Z';
const later = '2026-12-01T01:00:00.000Z';

let paths: AgentStatePaths;
let store: KeptStore | undefined;
let warnings: string[];

beforeEach(() => {
  paths = makeScratchState(process.getuid?.() ?? 0, platform);
  warnings = [];
});

afterEach(() => {
  store?.close();
  store = undefined;
});

const open = (now = at): KeptStore => {
  store?.close();
  store = openKeptStore({ now, paths, platform, warn: (message) => warnings.push(message) });
  return store;
};

const record = (recorded: unknown, formulaVersion = 1) =>
  ({ formula: 'brew.formula', formulaVersion, kind: 'record', recorded }) as const;

test('a recorded form is kept for its thing, and a later one replaces it and clears its outcome', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  const [first] = kept.all();
  kept.setOutcome('brew.formula:jq', first!.keptAt, {
    detail: 'jq is gone',
    outcome: 'drifted',
    since: at,
  });
  kept.apply('brew.formula:jq', record({ installed: true, pinned: true }, 2), later);
  expect(kept.all()).toEqual([
    {
      formula: 'brew.formula',
      formulaVersion: 2,
      keptAt: later,
      recorded: { installed: true, pinned: true },
      thing: 'brew.formula:jq',
    },
  ]);
});

test('a retire forgets the thing, and none leaves what was kept as it was', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.apply('brew.formula:fd', record({ installed: true }), at);
  kept.apply('brew.formula:jq', { kind: 'none' }, later);
  kept.apply('brew.formula:fd', { kind: 'retire' }, later);
  kept.apply('brew.formula:rg', { kind: 'retire' }, later);
  expect(kept.all().map(({ keptAt, thing }) => ({ keptAt, thing }))).toEqual([
    { keptAt: at, thing: 'brew.formula:jq' },
  ]);
});

test('a move keeps the thing under its new name with its outcome and since, and survives a restart', () => {
  const kept = open();
  const from = 'scripts.step:api.env.sync';
  const to = 'scripts.step:api.project.env.sync';
  kept.apply(from, { ...record({ name: 'api.env.sync' }, 2), formula: 'scripts.step' }, at);
  kept.apply(
    'scripts.step:cli.source.clone',
    { ...record({ name: 'cli' }, 2), formula: 'scripts.step' },
    at,
  );
  const drift = { detail: 'found 2', outcome: 'drifted', since: at } as const;
  kept.setOutcome(from, kept.all()[0]!.keptAt, drift);
  kept.apply(
    'scripts.move:["api.env.sync","api.project.env.sync"]',
    {
      formula: 'scripts.step',
      formulaVersion: 2,
      from,
      kind: 'move',
      recorded: { name: 'api.project.env.sync' },
      to,
    },
    later,
  );
  const moved = {
    drift,
    formula: 'scripts.step',
    formulaVersion: 2,
    keptAt: later,
    recorded: { name: 'api.project.env.sync' },
    thing: to,
  };
  // The sibling is left as it was, and nothing is kept under the move's own id.
  expect(kept.all().map(({ thing }) => thing)).toEqual([
    'scripts.step:api.project.env.sync',
    'scripts.step:cli.source.clone',
  ]);
  expect(kept.all()[0]).toEqual(moved);
  expect(open(later).all()[0]).toEqual(moved);
});

test('a refused recorded form is kept as a marker with its reason', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.apply(
    'brew.formula:jq',
    {
      formula: 'brew.formula',
      formulaVersion: 1,
      kind: 'refused',
      reason: 'its recorded form held a credential',
    },
    later,
  );
  expect(kept.all()).toEqual([
    {
      formula: 'brew.formula',
      formulaVersion: 1,
      keptAt: later,
      recorded: null,
      thing: 'brew.formula:jq',
      unchecked: 'its recorded form held a credential',
    },
  ]);
});

test('the things are given in order of their names', () => {
  const kept = open();
  for (const name of ['b', 'c', 'a']) {
    kept.apply(`test.step:${name}`, record(name), at);
  }
  expect(kept.all().map(({ thing }) => thing)).toEqual([
    'test.step:a',
    'test.step:b',
    'test.step:c',
  ]);
});

test('an outcome is kept with the thing, and is not written over a thing kept again since', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.setOutcome('brew.formula:jq', at, { detail: 'gone', outcome: 'drifted', since: at });
  expect(kept.all()[0]?.drift).toEqual({ detail: 'gone', outcome: 'drifted', since: at });
  kept.apply('brew.formula:jq', record({ installed: true }), later);
  kept.setOutcome('brew.formula:jq', at, { detail: 'gone', outcome: 'drifted', since: at });
  expect(kept.all()[0]?.drift).toBeUndefined();
  kept.setOutcome('brew.formula:jq', later, { detail: 'gone', outcome: 'drifted', since: later });
  kept.setOutcome('brew.formula:jq', later, undefined);
  expect(kept.all()[0]?.drift).toBeUndefined();
});

test('a marker replaces a recorded form, keeping the thing and its formula version', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.toMarker('brew.formula:jq', at, 'brew.formula version 1 is no longer held');
  expect(kept.all()).toEqual([
    {
      formula: 'brew.formula',
      formulaVersion: 1,
      keptAt: at,
      recorded: null,
      thing: 'brew.formula:jq',
      unchecked: 'brew.formula version 1 is no longer held',
    },
  ]);
});

test('a thing whose formula was retired keeps its recorded form, loses its outcome, and stays retired', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.setOutcome('brew.formula:jq', at, { detail: 'jq is gone', outcome: 'drifted', since: at });
  kept.markFormulaRetired('brew.formula:jq', at, later);
  const retired = {
    formula: 'brew.formula',
    formulaRetiredAt: later,
    formulaVersion: 1,
    keptAt: at,
    recorded: { installed: true },
    thing: 'brew.formula:jq',
  };
  expect(kept.all()).toEqual([retired]);
  // Marking it again does not move when it was first found retired.
  kept.markFormulaRetired('brew.formula:jq', at, '2026-12-01T02:00:00.000Z');
  expect(open(later).all()).toEqual([retired]);
});

test('a later operation on a retired thing replaces it, and it is checked again', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.markFormulaRetired('brew.formula:jq', at, at);
  kept.apply('brew.formula:jq', record({ installed: true }, 2), later);
  expect(kept.all()[0]).not.toHaveProperty('formulaRetiredAt');
  // A mark meant for the row kept before is not written over the one kept since.
  kept.markFormulaRetired('brew.formula:jq', at, later);
  expect(kept.all()[0]).not.toHaveProperty('formulaRetiredAt');
});

test('a marker for a lost version can still be found retired', () => {
  const kept = open();
  kept.apply('brew.formula:jq', record({ installed: true }), at);
  kept.toMarker('brew.formula:jq', at, 'brew.formula version 1 is no longer held');
  kept.markFormulaRetired('brew.formula:jq', at, later);
  expect(kept.all()[0]).toMatchObject({
    formulaRetiredAt: later,
    recorded: null,
    unchecked: 'brew.formula version 1 is no longer held',
  });
});

test('a store from before retirement is migrated, keeping every thing it held', () => {
  mkdirSync(paths.keptFolder, { mode: 0o700 });
  const database = new Database(paths.kept, { create: true });
  database.run(keptMigrations[0]!.sql);
  database.run('PRAGMA user_version = 1');
  database.run(
    `INSERT INTO kept_thing (thing, formula, formula_version, recorded, unchecked, kept_at) VALUES ('brew.formula:jq', 'brew.formula', 1, '{"installed":true}', NULL, '${at}')`,
  );
  database.close();
  expect(open().all()).toEqual([
    {
      formula: 'brew.formula',
      formulaVersion: 1,
      keptAt: at,
      recorded: { installed: true },
      thing: 'brew.formula:jq',
    },
  ]);
  expect(warnings).toEqual([]);
});

test('what is kept survives a restart and the state-shift log moving aside', () => {
  open().apply('brew.formula:jq', record({ installed: true }), at);
  const log = openLocalLog({ now: at, paths, platform });
  moveAsideForConflict(log, { now: later, paths, platform }).close();
  expect(
    open(later)
      .all()
      .map(({ thing }) => thing),
  ).toEqual(['brew.formula:jq']);
  expect(warnings).toEqual([]);
});

test('a store the Agent cannot read is moved aside whole, with a warning, and a new one starts empty', () => {
  open().apply('brew.formula:jq', record({ installed: true }), at);
  store?.close();
  store = undefined;
  writeFileSync(paths.kept, 'not a database');
  const kept = open(later);
  expect(kept.all()).toEqual([]);
  const [moved] = readdirSync(paths.movedAside);
  expect(moved).toBe('kept-2026-12-01T01-00-00.000Z');
  expect(existsSync(join(paths.movedAside, moved!, 'kept.db'))).toBe(true);
  expect(warnings).toEqual([
    expect.stringContaining(join(paths.movedAside, 'kept-2026-12-01T01-00-00.000Z')),
  ]);
  kept.apply('brew.formula:jq', record({ installed: true }), later);
  expect(kept.all()).toHaveLength(1);
});

test('a store a later version wrote is moved aside, and a new one starts empty', () => {
  open().apply('brew.formula:jq', record({ installed: true }), at);
  store?.close();
  store = undefined;
  const database = new Database(paths.kept);
  database.run(`PRAGMA user_version = ${keptMigrations.length + 1}`);
  database.close();
  expect(open(later).all()).toEqual([]);
  expect(readdirSync(paths.movedAside)).toEqual(['kept-2026-12-01T01-00-00.000Z']);
  expect(warnings).toHaveLength(1);
});
