import { expect, test } from 'vite-plus/test';

import type { Operation as HqOperation } from '../apply/ops.js';
import { operation } from '../formula/formula.js';
import { hqOperation } from '../formulas/bridge.js';
import { filesFile } from '../formulas/files.js';
import { gitConfig } from '../formulas/git.js';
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

test('hq operations merge as before and are bridged; files.file and git.config take the places of write-file and git-config', () => {
  const zshrc: HqOperation = {
    kind: 'write-file',
    path: '~/.zshrc',
    content: 'z',
    expectSha256: null,
  };
  const tmux = operation(filesFile, { path: '~/.tmux.conf', content: 't', replaces: null });
  const branch = operation(gitConfig, { key: 'init.defaultbranch', value: 'main' });
  const run = planRun([
    change('packages.brew', { kind: 'brew-cask', cask: 'ghostty', adopt: false }),
    change('mise', { kind: 'mise-install', tools: ['node'] }),
    change('git', branch),
    change('shell', zshrc),
    change('files', tmux),
    change('harness.claude', {
      kind: 'merge-settings',
      path: '~/.claude/settings.json',
      format: 'json',
      set: [{ key: ['a'], value: 1 }],
    }),
    change('mise', { kind: 'mise-install', tools: ['codex', 'node'] }),
    { ...change('git'), action: 'unmanaged' },
  ]);
  expect(run).toEqual([
    operation(hqOperation, zshrc),
    tmux,
    operation(hqOperation, { kind: 'mise-install', tools: ['node', 'codex'] }),
    operation(hqOperation, {
      kind: 'merge-settings',
      path: '~/.claude/settings.json',
      format: 'json',
      set: [{ key: ['a'], value: 1 }],
    }),
    branch,
    operation(hqOperation, { kind: 'brew-cask', cask: 'ghostty', adopt: false }),
  ]);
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
