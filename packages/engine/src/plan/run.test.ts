import { expect, test } from 'vite-plus/test';

import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import { builtInFormulas } from '../formulas/index.js';
import { settingsKey } from '../formulas/settings.js';
import { planRun } from './run.js';
import type { Change } from './types.js';

const change = (provider: string, op?: Change['op']): Change => ({
  provider,
  action: 'install',
  item: provider,
  detail: '',
  ...(op === undefined ? {} : { op }),
});

/**
 * The order of a run, written out here rather than imported, so a change to it fails this test.
 */
const runOrder = [
  'packages.updates',
  'files.file',
  'files.link',
  'files.retire',
  'handspike.binary',
  'settings.key',
  'scripts.step',
  'packages.item',
  'jobs.schedule',
];
/** Formulas that share the place of another in `runOrder`. */
const sharing = ['scripts.move', 'scripts.outputs'];

/** An operation of a formula, by hand: planning reads only its formula, id, and requirements. */
const of = (formula: string, subject = 'x'): Operation => ({
  id: `${formula}:${subject}`,
  formula,
  formulaVersion: 1,
  inputs: { subject },
  requires: [],
});

test('every built-in formula has a place in the order of a run', () => {
  // A procedure's step and its down are never in a Node's own plan, so they have no place in that order.
  const planned = [...builtInFormulas.keys()].filter((name) => !name.startsWith('procedures.'));
  expect([...runOrder, ...sharing].toSorted()).toEqual(planned.toSorted());
});

test('a read of script outputs keeps its place among the script steps it supplies', () => {
  const ops = [of('scripts.outputs', 'a'), of('scripts.step', 'b'), of('scripts.step', 'a')];
  const run = planRun([
    change('files', of('files.file')),
    ...ops.map((op) => change('scripts', op)),
  ]);
  expect(run.map((op) => op.id)).toEqual([
    'files.file:x',
    'scripts.outputs:a',
    'scripts.step:b',
    'scripts.step:a',
  ]);
  expect(planRun(ops.toReversed().map((op) => change('scripts', op))).map((op) => op.id)).toEqual([
    'scripts.step:a',
    'scripts.step:b',
    'scripts.outputs:a',
  ]);
});

test('a run orders operations by formula, and within one formula keeps the order of the changes', () => {
  const ops = runOrder.toReversed().flatMap((f) => [of(f, 'a'), of(f, 'b')]);
  const run = planRun([...ops.map((op) => change(op.formula, op)), change('settings')]);
  expect(run.map((op) => op.id)).toEqual(runOrder.flatMap((f) => [`${f}:a`, `${f}:b`]));
});

test('an operation whose formula has no place in the order of a run is a planning error', () => {
  expect(() => planRun([change('x', of('nobody.thing'))])).toThrow(
    'nobody.thing has no place in the order of a run',
  );
});

/** A key in a tool's settings file, which a planner may make require other operations. */
const key = (requires: string[] = []) =>
  operation(
    settingsKey,
    { path: '~/.config/tool/settings.json', format: 'json', key: ['mode'], value: 'main' },
    requires,
  );

test('the same formula operation from two planners runs once, and a requirement on an unselected planner is dropped', () => {
  const tmux = operation(filesFile, { path: '~/.tmux.conf', content: 't', replaces: null });
  const mode = key([tmux.id, 'files.file:~/.unplanned']);
  const planned = { ...change('settings', mode), satisfied: ['files.file:~/.unplanned'] };
  expect(planRun([planned, change('files', tmux), change('x', tmux)])).toEqual([
    tmux,
    { ...mode, requires: [tmux.id] },
  ]);
  const byFiles = { ...planned, plannedBy: { [tmux.id]: 'files' } };
  expect(() => planRun([byFiles])).toThrow('files.file:~/.tmux.conf');
  expect(planRun([byFiles], ['settings'])).toEqual([{ ...mode, requires: [] }]);
});

const typo = key(['files.file:~/.config/tool/config.tom', 'files.file:~/.config/tol/init']);
const typoPlanners = {
  'files.file:~/.config/tool/config.tom': 'files',
  'files.file:~/.config/tol/init': 'files',
};

test('a misspelled requirement throws when its planner is selected, or when no planner is named for it', () => {
  const byFiles = { ...change('tool', typo), plannedBy: typoPlanners };
  expect(() => planRun([byFiles], ['files', 'tool'])).toThrow(`${typo.id} requires`);
  expect(() => planRun([change('files', typo)], ['files'])).toThrow(`${typo.id} requires`);
  expect(() => planRun([change('tool', typo)], ['tool'])).toThrow(`${typo.id} requires`);
});

test('a full run throws on a requirement nobody carries or reported true, whatever planner is named for it', () => {
  const byFiles = { ...change('tool', typo), plannedBy: typoPlanners };
  expect(() => planRun([byFiles])).toThrow(`${typo.id} requires`);
});

test('two changes that name different planners for one id are a planning error', () => {
  const id = 'files.file:~/.config/tool/config.toml';
  const mode = key([id]);
  expect(() =>
    planRun(
      [
        { ...change('settings', mode), plannedBy: { [id]: 'settings' } },
        { ...change('tool', mode), plannedBy: { [id]: 'files' } },
      ],
      ['tool'],
    ),
  ).toThrow(`${id} is planned by settings and by files`);
});
