import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { redacted } from '../capture/redact.js';
import type { RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { gitConfig } from './git.js';
import { builtInFormulas } from './index.js';

const home = () => mkdtempSync(join(tmpdir(), 'handspike-git-'));

/**
 * A scripted git with one global config: `values` maps a key to its (origin file, value) pairs.
 * `--replace-all` sets the key to one value in ~/.gitconfig, as git does when that file is used.
 */
function git(dir: string, values: Record<string, [string, string][]>) {
  return (args: readonly string[]): RunResult => {
    const key = args.at(-1) ?? '';
    if (args.includes('--get-all')) {
      const pairs = values[key] ?? [];
      return pairs.length === 0
        ? { code: 1, stdout: '', stderr: '' }
        : {
            code: 0,
            stdout: pairs.map(([origin, value]) => `file:${origin}\0${value}\0`).join(''),
            stderr: '',
          };
    }
    if (args.includes('--replace-all')) {
      const [k, v] = args.slice(-2) as [string, string];
      values[k] = [[join(dir, '.gitconfig'), v]];
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 129, stdout: '', stderr: 'usage' };
  };
}

function run(dir: string, values: Record<string, [string, string][]>, ops: Operation[]) {
  const executor = scriptedExecutor(dir, { git: git(dir, values) });
  return {
    executor,
    results: runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      ops,
    ),
  };
}

const set = (key: string, value: string) => operation(gitConfig, { key, value });

test('git.config is a user formula named for the key', () => {
  const op = set('init.defaultbranch', 'main');
  expect(op.id).toBe('git.config:init.defaultbranch');
  expect(gitConfig.describe({ key: 'init.defaultbranch', value: 'main' })).toBe(
    'git config --global init.defaultbranch',
  );
  expect([gitConfig.privilege, gitConfig.version]).toEqual(['user', 1]);
});

test('an unset key is set with --replace-all, after backing up both global files', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '[user]\n\tname = Example\n');
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const { executor, results } = run(dir, {}, [set('init.defaultbranch', 'main')]);
  const [result] = await results;
  expect(result?.status).toBe('completed');
  expect(executor.calls).toEqual([
    ['git', 'config', '--global', '--null', '--show-origin', '--get-all', 'init.defaultbranch'],
    ['git', 'config', '--global', '--replace-all', 'init.defaultbranch', 'main'],
    ['git', 'config', '--global', '--null', '--show-origin', '--get-all', 'init.defaultbranch'],
  ]);
  expect(readFileSync(join(dir, 'backups/home/.gitconfig'), 'utf8')).toContain('name = Example');
  expect(readFileSync(join(dir, 'backups/home/.config/git/config'), 'utf8')).toBe('[core]\n');
});

test('one value equal to the input completes with nothing run; one different value is replaced', async () => {
  const dir = home();
  const gitconfig = join(dir, '.gitconfig');
  const { executor, results } = run(
    dir,
    { 'alias.st': [[gitconfig, 'status']], 'init.defaultbranch': [[gitconfig, 'master']] },
    [set('alias.st', 'status'), set('init.defaultbranch', 'main')],
  );
  expect((await results).map((r) => [r.status, r.detail.startsWith('already')])).toEqual([
    ['completed', true],
    ['completed', false],
  ]);
  expect(executor.calls.filter((c) => c.includes('--replace-all'))).toEqual([
    ['git', 'config', '--global', '--replace-all', 'init.defaultbranch', 'main'],
  ]);
});

test('several values, even one equal to the input, are replaced by one', async () => {
  const dir = home();
  const gitconfig = join(dir, '.gitconfig');
  const values: Record<string, [string, string][]> = {
    'url.x.insteadof': [
      [gitconfig, 'a'],
      [gitconfig, 'b'],
    ],
  };
  const [result] = await run(dir, values, [set('url.x.insteadof', 'a')]).results;
  expect(result?.status).toBe('completed');
  expect(values['url.x.insteadof']).toEqual([[gitconfig, 'a']]);
});

test('a value set in the XDG config file is an unknown shape, and nothing is changed', async () => {
  const dir = home();
  const xdg = join(dir, '.config/git/config');
  const { executor, results } = run(dir, { 'alias.st': [[xdg, 'st']] }, [
    set('alias.st', 'status'),
  ]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(xdg);
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
});

test('a git that fails to read or write fails the operation with its error', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    git: (args) =>
      args.includes('--get-all')
        ? { code: 1, stdout: '', stderr: '' }
        : { code: 4, stdout: '', stderr: 'error: could not lock config file' },
  });
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'b'),
      secrets: [],
      starting: async () => {},
    },
    [set('alias.st', 'status')],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('could not lock config file');
  const unreadable = scriptedExecutor(dir, {
    git: () => ({ code: 3, stdout: '', stderr: 'fatal: bad config line 1' }),
  });
  const [bad] = await runOperations(
    {
      executor: unreadable,
      formulas: builtInFormulas,
      backupDir: join(dir, 'b'),
      secrets: [],
      starting: async () => {},
    },
    [set('alias.st', 'status')],
  );
  expect(bad?.status).toBe('failed');
  expect(bad?.detail).toContain('bad config line 1');
});

test('the value of a token-named key is redacted, in the inputs and in what the probe found', async () => {
  const token = 'tok-1234567890-abcdef';
  const old = 'old-token-0987654321';
  expect(gitConfig.redact?.({ key: 'github.token', value: token })).toEqual({
    key: 'github.token',
    value: redacted(token),
  });
  expect(gitConfig.redact?.({ key: 'alias.st', value: 'status' })).toEqual({
    key: 'alias.st',
    value: 'status',
  });
  const dir = home();
  const xdg = join(dir, '.config/git/config');
  const [result] = await run(dir, { 'github.token': [[xdg, old]] }, [set('github.token', token)])
    .results;
  expect(result?.status).toBe('failed');
  expect(JSON.stringify(result)).not.toContain(old);
  expect(JSON.stringify(result)).not.toContain(token);
  expect(result?.detail).toContain(redacted(old));
});
