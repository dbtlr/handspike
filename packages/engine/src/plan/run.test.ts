import { expect, test } from 'vite-plus/test';

import type { Operation as HqOperation } from '../apply/ops.js';
import { operation } from '../formula/formula.js';
import { hqOperation } from '../formulas/bridge.js';
import { filesFile } from '../formulas/files.js';
import { gitConfig } from '../formulas/git.js';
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
  const satisfied = new Set(['files.file:~/.unplanned']);
  expect(
    planRun([change('git', branch), change('files', tmux), change('x', tmux)], [], satisfied),
  ).toEqual([tmux, { ...branch, requires: [tmux.id] }]);
  expect(() => planRun([change('git', branch)])).toThrow('files.file:~/.tmux.conf');
  expect(planRun([change('git', branch)], ['git'])).toEqual([{ ...branch, requires: [] }]);
});
