import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import { redacted } from '../capture/redact.js';
import type { RunResult } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { gitConfig } from './git.js';
import { builtInFormulas } from './index.js';

const home = () => makeScratchDirectory('git');

/** Where the fake reads the environment: the XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL it gives. */
type Env = { xdgConfigHome?: string; gitConfigGlobal?: string };

/**
 * The XDG config file, as git 2.56 finds it: under an absolute XDG_CONFIG_HOME, under ~/.config
 * when the variable is unset or empty, and none at all when it is relative.
 */
const xdgFile = (dir: string, env: Env): string | null => {
  const value = env.xdgConfigHome ?? '';
  if (value === '') {
    return join(dir, '.config/git/config');
  }
  return value.startsWith('/') ? join(value, 'git/config') : null;
};

/**
 * A scripted git with one global config: `values` maps a key to its (origin file, value) pairs.
 * As real git does, a read with `--global` sees a value from any other file, one ~/.gitconfig
 * includes, only with `--includes`. `--replace-all` sets the key to one value in the file git writes: ~/.gitconfig when it exists,
 * else the XDG config file when that exists, else a new ~/.gitconfig.
 */
function git(dir: string, values: Record<string, [string, string][]>, env: Env = {}) {
  return (args: readonly string[]): RunResult => {
    const key = args.at(-1) ?? '';
    if (args.includes('--get-all')) {
      const xdg = xdgFile(dir, env);
      const read = new Set([join(dir, '.gitconfig'), ...(xdg === null ? [] : [xdg])]);
      const pairs = (values[key] ?? []).filter(
        ([origin]) => args.includes('--includes') || read.has(origin),
      );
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
      const gitconfig = join(dir, '.gitconfig');
      const written =
        !existsSync(gitconfig) && xdgFile(dir, env) !== null && existsSync(xdgFile(dir, env) ?? '')
          ? (xdgFile(dir, env) ?? gitconfig)
          : gitconfig;
      if (!existsSync(written)) {
        writeFileSync(written, '');
      }
      values[k] = [[written, v]];
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 129, stdout: '', stderr: 'usage' };
  };
}

/** A scripted `printenv` that knows only XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL. */
const printenv =
  (env: Env) =>
  (args: readonly string[]): RunResult => {
    const value = { XDG_CONFIG_HOME: env.xdgConfigHome, GIT_CONFIG_GLOBAL: env.gitConfigGlobal }[
      args[0] as 'XDG_CONFIG_HOME' | 'GIT_CONFIG_GLOBAL'
    ];
    return value === undefined
      ? { code: 1, stdout: '', stderr: '' }
      : { code: 0, stdout: `${value}\n`, stderr: '' };
  };

function run(
  dir: string,
  values: Record<string, [string, string][]>,
  ops: Operation[],
  env: Env = {},
) {
  const executor = scriptedExecutor(dir, { git: git(dir, values, env), printenv: printenv(env) });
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
  expect([gitConfig.privilege, gitConfig.version]).toEqual(['user', 2]);
});

test('an unset key is set with --replace-all, after backing up ~/.gitconfig, the file git writes', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '[user]\n\tname = Example\n');
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const { executor, results } = run(dir, {}, [set('init.defaultbranch', 'main')]);
  const [result] = await results;
  expect(result?.status).toBe('completed');
  expect(executor.calls).toEqual([
    ['printenv', 'GIT_CONFIG_GLOBAL'],
    [
      'git',
      'config',
      '--global',
      '--includes',
      '--null',
      '--show-origin',
      '--get-all',
      'init.defaultbranch',
    ],
    ['git', 'config', '--global', '--replace-all', 'init.defaultbranch', 'main'],
    ['printenv', 'GIT_CONFIG_GLOBAL'],
    [
      'git',
      'config',
      '--global',
      '--includes',
      '--null',
      '--show-origin',
      '--get-all',
      'init.defaultbranch',
    ],
  ]);
  expect(readFileSync(join(dir, 'backups/home/.gitconfig'), 'utf8')).toContain('name = Example');
  expect(existsSync(join(dir, 'backups/home/.config'))).toBe(false);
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

test('an origin git prints with a repeated slash, as it does for a home of /, is ~/.gitconfig', async () => {
  const dir = home();
  const { executor, results } = run(dir, { 'alias.st': [[`${dir}//.gitconfig`, 'status']] }, [
    set('alias.st', 'status'),
  ]);
  expect((await results).map((r) => [r.status, r.detail.startsWith('already')])).toEqual([
    ['completed', true],
  ]);
  expect(executor.calls.filter((c) => c.includes('--replace-all'))).toEqual([]);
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

test('a ~/.gitconfig that is a symbolic link is an unknown shape, and nothing is written', async () => {
  const dir = home();
  mkdirSync(join(dir, 'dotfiles/git'), { recursive: true });
  writeFileSync(join(dir, 'dotfiles/gitconfig'), '[user]\n\tname = Example\n');
  symlinkSync('dotfiles/gitconfig', join(dir, '.gitconfig'));
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('symlink');
  expect(result?.detail).toContain('dotfiles/gitconfig');
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(readFileSync(join(dir, 'dotfiles/gitconfig'), 'utf8')).toBe('[user]\n\tname = Example\n');
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a linked XDG config file beside a regular ~/.gitconfig, which git writes, is left alone', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  mkdirSync(join(dir, 'dotfiles'));
  writeFileSync(join(dir, 'dotfiles/git-config'), '[core]\n');
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  symlinkSync('../../dotfiles/git-config', join(dir, '.config/git/config'));
  const [result] = await run(dir, {}, [set('alias.st', 'status')]).results;
  expect(result?.status).toBe('completed');
  expect(readFileSync(join(dir, 'dotfiles/git-config'), 'utf8')).toBe('[core]\n');
  expect(existsSync(join(dir, 'backups/home/.config'))).toBe(false);
  expect(existsSync(join(dir, 'backups/home/dotfiles'))).toBe(false);
});

test('with no ~/.gitconfig, an XDG config file that is a symbolic link is an unknown shape', async () => {
  const dir = home();
  mkdirSync(join(dir, 'dotfiles'));
  writeFileSync(join(dir, 'dotfiles/git-config'), '[core]\n');
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  symlinkSync('../../dotfiles/git-config', join(dir, '.config/git/config'));
  const linked = run(dir, {}, [set('alias.st', 'status')]);
  expect((await linked.results)[0]?.status).toBe('failed');
  expect(linked.executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(readFileSync(join(dir, 'dotfiles/git-config'), 'utf8')).toBe('[core]\n');
});

test('with no ~/.gitconfig and an XDG config file, git would write the XDG file: an unknown shape, before applying', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(join(dir, '.config/git/config'));
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(existsSync(join(dir, '.gitconfig'))).toBe(false);

  const moved = home();
  const xdgConfigHome = join(moved, 'xdg');
  mkdirSync(join(xdgConfigHome, 'git'), { recursive: true });
  writeFileSync(join(xdgConfigHome, 'git/config'), '[core]\n');
  const elsewhere = run(moved, {}, [set('alias.st', 'status')], { xdgConfigHome });
  const [refused] = await elsewhere.results;
  expect(refused?.status).toBe('failed');
  expect(refused?.detail).toContain(join(xdgConfigHome, 'git/config'));
  expect(elsewhere.executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
});

test('while XDG_CONFIG_HOME is set, ~/.config/git/config is not the XDG file git reads', async () => {
  const dir = home();
  const xdgConfigHome = join(dir, 'xdg');
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const [result] = await run(dir, {}, [set('alias.st', 'status')], { xdgConfigHome }).results;
  expect(result?.status).toBe('completed');
  expect(existsSync(join(dir, '.gitconfig'))).toBe(true);
});

test('an XDG_CONFIG_HOME with a .. part is a shape the formula does not know, naming the value', async () => {
  const node = join(home(), 'node');
  const dir = join(node, 'home');
  const outside = join(node, 'outside');
  mkdirSync(join(outside, 'sub'), { recursive: true });
  mkdirSync(join(outside, 'git'));
  mkdirSync(dir);
  writeFileSync(join(outside, 'real-config'), '[core]\n');
  symlinkSync('../real-config', join(outside, 'git/config'));
  symlinkSync('../outside/sub', join(dir, 'link'));
  const xdgConfigHome = `${dir}/link/..`;
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')], { xdgConfigHome });
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('git.config does not know this shape');
  expect(result?.detail).toContain(JSON.stringify({ XDG_CONFIG_HOME: xdgConfigHome }));
  expect(result?.detail).toContain('has a .. part');
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(readFileSync(join(outside, 'real-config'), 'utf8')).toBe('[core]\n');
});

test('an XDG_CONFIG_HOME that holds the replacement character, so was not valid UTF-8, is a shape the formula does not know', async () => {
  const dir = home();
  const xdgConfigHome = `${dir}/xdg-\uFFFD`;
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')], { xdgConfigHome });
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('git.config does not know this shape');
  expect(result?.detail).toContain(JSON.stringify({ XDG_CONFIG_HOME: xdgConfigHome }));
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(existsSync(join(dir, '.gitconfig'))).toBe(false);
});

test('a relative XDG_CONFIG_HOME means no XDG file, as git 2.56 reads it, so ~/.gitconfig is written', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const { results } = run(dir, {}, [set('alias.st', 'status')], { xdgConfigHome: 'xdg' });
  const [result] = await results;
  expect(result?.status).toBe('completed');
  expect(existsSync(join(dir, '.gitconfig'))).toBe(true);
  expect(readFileSync(join(dir, '.config/git/config'), 'utf8')).toBe('[core]\n');
});

test('an empty XDG_CONFIG_HOME is unset, so ~/.config/git/config is the XDG file', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config/git'), { recursive: true });
  writeFileSync(join(dir, '.config/git/config'), '[core]\n');
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')], { xdgConfigHome: '' });
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(join(dir, '.config/git/config'));
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
});

test('a GIT_CONFIG_GLOBAL in the environment is an unknown shape, naming it, before anything is applied', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  const other = join(dir, 'elsewhere.gitconfig');
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')], {
    gitConfigGlobal: other,
  });
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('GIT_CONFIG_GLOBAL');
  expect(result?.detail).toContain(other);
  expect(executor.calls.some((c) => c[0] === 'git')).toBe(false);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a GIT_CONFIG_GLOBAL that is set but empty is an unknown shape, before anything is applied', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  const { executor, results } = run(dir, {}, [set('alias.st', 'status')], {
    gitConfigGlobal: '',
  });
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('GIT_CONFIG_GLOBAL is set but empty');
  expect(executor.calls.some((c) => c[0] === 'git')).toBe(false);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a value set in a file ~/.gitconfig includes is an unknown shape, naming the file, and nothing is changed', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '[include]\n\tpath = included\n');
  const included = join(dir, 'included');
  const { executor, results } = run(dir, { 'alias.st': [[included, 'status']] }, [
    set('alias.st', 'status'),
  ]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(included);
  expect(executor.calls.some((c) => c.includes('--replace-all'))).toBe(false);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('a git that fails to read or write fails the operation with its error', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    printenv: printenv({}),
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
    printenv: printenv({}),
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

/** Loom's host as the local executor reads it, with the account's `HOME` as given. */
function realHost(folder: string, accountHome: string, path: string): LoomHost {
  const handle = processHandle();
  return {
    home: accountHome,
    env: { PATH: path, HOME: accountHome },
    spawn: (command, args, options) =>
      handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? folder,
        env: options?.env ?? {},
      }),
  } as Partial<LoomHost> as LoomHost;
}

test('with real git, an account HOME that ends in a slash sets the key as one without it does', async (context) => {
  const realGit = Bun.which('git');
  if (realGit === null || Bun.spawnSync([realGit, '--version']).exitCode !== 0) {
    context.skip('git is not installed');
  }
  const path = `${dirname(realGit ?? '/usr/bin/git')}:/usr/bin:/bin`;
  const outcomes = [];
  for (const slash of ['', '/']) {
    const dir = join(makeScratchDirectory('git'), 'node', 'home');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.gitconfig'), '[alias]\n\tst = old\n');
    const executor = localExecutor(
      realHost(dir, `${dir}${slash}`, path),
      new AbortController().signal,
    );
    const [result] = await runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      [set('alias.st', 'status')],
    );
    outcomes.push([result?.status, readFileSync(join(dir, '.gitconfig'), 'utf8')]);
  }
  expect(outcomes[0]?.[0]).toBe('completed');
  expect(outcomes[1]).toEqual(outcomes[0]);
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

test('a key set where ~/.gitconfig did not exist backs up nothing, though git then creates the file', async () => {
  const dir = home();
  const { results } = run(dir, {}, [set('init.defaultbranch', 'main'), set('pull.rebase', 'true')]);
  const done = await results;
  expect(done.map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(existsSync(join(dir, '.gitconfig'))).toBe(true);
  // Recorded as absent before the first apply, so the file git created is never taken for a backup.
  expect(existsSync(join(dir, 'backups/home/.gitconfig'))).toBe(false);
  for (const result of done) {
    expect(result.detail).not.toContain('backup in');
  }
});

test('git.config holds when the declared and the live value are one path, in full or with ~/', () => {
  const found = (value: string) => ({ values: [{ origin: 'x', value }] });
  const inputs = (value: string) => ({ key: 'core.excludesfile', value });
  expect(
    gitConfig.check(inputs('/home/user/.gitignore'), found('~/.gitignore'), '/home/user'),
  ).toBe(true);
  expect(
    gitConfig.check(inputs('~/.gitignore'), found('/home/user/.gitignore'), '/home/user'),
  ).toBe(true);
  expect(
    gitConfig.check(inputs('~/.gitignore'), found('/home/other/.gitignore'), '/home/user'),
  ).toBe(false);
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('git.config keeps a secret value only as its fingerprint, and the re-check compares fingerprints', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  const values: Record<string, [string, string][]> = {
    'github.token': [[join(dir, '.gitconfig'), 'example-secret-value']],
  };
  const executor = scriptedExecutor(dir, { git: git(dir, values), printenv: printenv({}) });
  const recorded = recordOf(
    gitConfig,
    { key: 'github.token', value: 'example-secret-value' },
    { values: [] },
  );
  expect(recorded).toEqual({ key: 'github.token', value: redacted('example-secret-value') });
  expect((await recheckOf(gitConfig, executor, recorded)).outcome).toBe('holds');
  values['github.token'] = [[join(dir, '.gitconfig'), 'example-other-value']];
  const drifted = await recheckOf(gitConfig, executor, recorded);
  expect(drifted.outcome).toBe('drifted');
  expect(drifted.detail).toContain(redacted('example-other-value'));
  expect(drifted.detail).not.toContain('example-other-value');
});

test('git.config: a plain value is kept as it is, and a hand change is drift', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  const values: Record<string, [string, string][]> = {
    'init.defaultbranch': [[join(dir, '.gitconfig'), 'main']],
  };
  const executor = scriptedExecutor(dir, { git: git(dir, values), printenv: printenv({}) });
  const recorded = recordOf(
    gitConfig,
    { key: 'init.defaultbranch', value: 'main' },
    { values: [] },
  );
  expect(recorded).toEqual({ key: 'init.defaultbranch', value: 'main' });
  expect((await recheckOf(gitConfig, executor, recorded)).outcome).toBe('holds');
  values['init.defaultbranch'] = [[join(dir, '.gitconfig'), 'trunk']];
  expect((await recheckOf(gitConfig, executor, recorded)).outcome).toBe('drifted');
});

test('git.config: a secret-named value written as a home path in full holds after its run (ADR-0039)', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '');
  const values: Record<string, [string, string][]> = {};
  const executor = scriptedExecutor(dir, { git: git(dir, values), printenv: printenv({}) });
  const kept: unknown[] = [];
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
      ended: (_result, _index, k) => {
        kept.push(k);
      },
    },
    [operation(gitConfig, { key: 'http.cookiefile', value: `${dir}/.gitcookies` })],
  );
  expect(results.map((r) => r.status)).toEqual(['completed']);
  const record = kept[0] as { kind: string; recorded: unknown };
  expect(record.kind).toBe('record');
  expect((await recheckOf(gitConfig, executor, record.recorded)).outcome).toBe('holds');
});
