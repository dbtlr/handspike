import { expect, test } from 'vite-plus/test';

import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import { gitConfig } from '../formulas/git.js';
import { builtInFormulas } from '../formulas/index.js';
import { miseTool } from '../formulas/mise.js';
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
  'files.file',
  'handspike.binary',
  'installer.tool',
  'mise.tool',
  'skills.cli-skill',
  'skills.latest',
  'skills.folder',
  'settings.key',
  'git.config',
  'harness.entry',
  'brew.tap',
  'brew.formula',
  'workspace.clone',
  'mise.trust',
  'mise.dir-tools',
  't3.project',
  'brew.cask',
];

/** An operation of a formula, by hand: planning reads only its formula, id, and requirements. */
const of = (formula: string, subject = 'x'): Operation => ({
  id: `${formula}:${subject}`,
  formula,
  formulaVersion: 1,
  inputs: { subject },
  requires: [],
});

test('every built-in formula has a place in the order of a run', () => {
  expect(runOrder.toSorted()).toEqual([...builtInFormulas.keys()].toSorted());
});

test('a run orders operations by formula, and within one formula keeps the order of the changes', () => {
  const ops = runOrder.toReversed().flatMap((f) => [of(f, 'a'), of(f, 'b')]);
  const run = planRun([...ops.map((op) => change(op.formula, op)), change('git')]);
  expect(run.map((op) => op.id)).toEqual(runOrder.flatMap((f) => [`${f}:a`, `${f}:b`]));
});

test('an operation whose formula has no place in the order of a run is a planning error', () => {
  expect(() => planRun([change('x', of('nobody.thing'))])).toThrow(
    'nobody.thing has no place in the order of a run',
  );
});

test('the same formula operation from two planners runs once, and a requirement on an unselected planner is dropped', () => {
  const tmux = operation(filesFile, { path: '~/.tmux.conf', content: 't', replaces: null });
  const branch = operation(gitConfig, { key: 'init.defaultbranch', value: 'main' }, [
    tmux.id,
    'files.file:~/.unplanned',
  ]);
  const planned = { ...change('git', branch), satisfied: ['files.file:~/.unplanned'] };
  expect(planRun([planned, change('files', tmux), change('x', tmux)])).toEqual([
    tmux,
    { ...branch, requires: [tmux.id] },
  ]);
  const byFiles = { ...planned, plannedBy: { [tmux.id]: 'files' } };
  expect(() => planRun([byFiles])).toThrow('files.file:~/.tmux.conf');
  expect(planRun([byFiles], ['git'])).toEqual([{ ...branch, requires: [] }]);
});

const typo = operation(miseTool, { name: 'node', version: '22' }, [
  'files.file:~/.config/mise/config.tom',
  'installer.tool:mize',
]);

test('a misspelled requirement throws when its planner is selected, or when no planner is named for it', () => {
  const byMise = {
    ...change('harness.codex', typo),
    plannedBy: { 'files.file:~/.config/mise/config.tom': 'mise', 'installer.tool:mize': 'mise' },
  };
  expect(() => planRun([byMise], ['mise', 'harness.codex'])).toThrow('mise.tool:node requires');
  expect(() => planRun([change('mise', typo)], ['mise'])).toThrow('mise.tool:node requires');
  expect(() => planRun([change('harness.codex', typo)], ['harness.codex'])).toThrow(
    'mise.tool:node requires',
  );
});

test('a full run throws on a requirement nobody carries or reported true, whatever planner is named for it', () => {
  const byMise = {
    ...change('harness.codex', typo),
    plannedBy: { 'files.file:~/.config/mise/config.tom': 'mise', 'installer.tool:mize': 'mise' },
  };
  expect(() => planRun([byMise])).toThrow('mise.tool:node requires');
});

test('two changes that name different planners for one id are a planning error', () => {
  const id = 'files.file:~/.config/mise/config.toml';
  const node = operation(miseTool, { name: 'node', version: '22' }, [id]);
  expect(() =>
    planRun(
      [
        { ...change('mise', node), plannedBy: { [id]: 'mise' } },
        { ...change('harness.codex', node), plannedBy: { [id]: 'files' } },
      ],
      ['harness.codex'],
    ),
  ).toThrow(`${id} is planned by mise and by files`);
});
