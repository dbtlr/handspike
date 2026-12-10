import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { CaptureContext } from '../capture/types.js';
import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from '../formulas/index.js';
import { planRun } from '../plan/run.js';
import { workspacesPlanner } from '../plan/workspaces.js';
import { workspaces } from './workspaces.js';

const home = () => realpathSync(makeScratchDirectory('workspaces'));

/** A capture context over a temporary home, with programs scripted by name. */
function context(dir: string, programs: Record<string, ScriptedProgram>): CaptureContext {
  const executor = scriptedExecutor(dir, programs);
  return {
    host: {
      name: 'node-a',
      os: 'darwin',
      roles: [],
      access: 'admin',
      lifecycle: 'long-lived',
      harnesses: [],
      tags: [],
      grants: [],
    },
    home: dir,
    env: {},
    workspaceRoot: '~/code',
    files: [],
    executor,
    signal: new AbortController().signal,
    run: executor.run,
    memo: (_key, read) => read(),
  };
}

type Workspace = {
  name: string;
  git: { remote: string | null; severalOrigins?: boolean } | null;
  mise: unknown;
};

async function captured(ctx: CaptureContext): Promise<Workspace[]> {
  const observation = await workspaces.capture(ctx);
  if (observation.status !== 'captured') {
    throw new Error(observation.summary);
  }
  return (observation.data as { workspaces: Workspace[] }).workspaces;
}

/** The plan of a declared `api` workspace of remote `r/api`, from one capture. */
async function planned(ctx: CaptureContext, remote = 'r/api') {
  const observation = await workspaces.capture(ctx);
  const composed = {
    data: { workspaces: { root: '~/code', repos: [{ name: 'api', remote, trust: true }] } },
  };
  const changes = await workspacesPlanner.plan(
    composed as never,
    new Map([['workspaces', { provider: 'workspaces', ...observation }]]),
    ctx.home,
  );
  return planRun(changes, ['workspaces']);
}

/** A git that answers for a clone of `r/api`, as git stores it, and a branch. */
const cloneOf =
  (remote: string): ScriptedProgram =>
  (args) =>
    args.includes('--is-inside-work-tree')
      ? { code: 0, stdout: 'true\n\n', stderr: '' }
      : args.includes('remote.origin.url')
        ? { code: 0, stdout: `${remote}\0`, stderr: '' }
        : { code: 0, stdout: 'main\n', stderr: '' };

/** A workspace folder `~/code/api` that is a clone, with the given files in it. */
function workspace(dir: string, files: Record<string, string>): string {
  const path = join(dir, 'code/api');
  mkdirSync(join(path, '.git'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(path, name), content);
  }
  return path;
}

test('the folder trust capture reads is the folder’s own line, not a trusted parent’s', async () => {
  const dir = home();
  workspace(dir, { 'mise.toml': '' });
  // The real `mise trust --show` lists the outermost folder with a config first, the home as `~`.
  const mise: ScriptedProgram = (args) =>
    args[0] === 'trust'
      ? { code: 0, stdout: '~/code: trusted\n~/code/api: untrusted\n', stderr: '' }
      : { code: 0, stdout: '{}', stderr: '' };
  const ctx = context(dir, { git: cloneOf('r/api'), mise });
  expect((await captured(ctx))[0]?.mise).toEqual({ trusted: false, missing: [] });
  expect((await planned(ctx)).map((op) => op.id)).toEqual(['mise.trust:~/code/api']);
});

test('capture counts only the tools the folder’s own config files ask for, and a run leaves none missing', async () => {
  const dir = home();
  const path = workspace(dir, {
    'mise.toml': '[tools]\nnode = "22"\n',
    'mise.local.toml': '[tools]\njq = "1.7"\n',
  });
  const installed = new Set<string>();
  const mise = (args: readonly string[], options?: RunOptions): RunResult => {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'trust') {
      return ok(`${options?.cwd}: trusted\n`);
    }
    if (args[0] === 'ls') {
      const tool = (name: string, version: string, file: string) => [
        {
          version,
          requested_version: version,
          installed: installed.has(`${name}@${version}`),
          source: { type: 'mise.toml', path: join(path, file) },
        },
      ];
      return ok(
        JSON.stringify({
          node: tool('node', '22', 'mise.toml'),
          jq: tool('jq', '1.7', 'mise.local.toml'),
        }),
      );
    }
    if (args[0] === 'install') {
      for (const name of args.slice(1)) {
        installed.add(name);
      }
    }
    return ok();
  };
  const ctx = context(dir, { git: cloneOf('r/api'), mise });
  expect((await captured(ctx))[0]?.mise).toEqual({ trusted: true, missing: ['node@22'] });
  const ops = await planned(ctx);
  expect(ops.map((op) => op.id)).toEqual(['mise.dir-tools:~/code/api']);
  const executor = scriptedExecutor(dir, { mise });
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    ops,
  );
  expect(results.map((r) => r.status)).toEqual(['completed']);
  expect((await captured(ctx))[0]?.mise).toEqual({ trusted: true, missing: [] });
});

/** The real git, with a global config file of the test's choosing. */
const gitWith =
  (globalConfig: string): ScriptedProgram =>
  (args, options) => {
    const result = spawnSync('git', [...args], {
      cwd: options?.cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };

test('capture reads origin as git stored it, so a url insteadOf rule plans no change', async () => {
  const dir = home();
  const config = join(dir, 'gitconfig');
  writeFileSync(config, `[url "https://example.com/"]\n\tinsteadOf = mine:\n`);
  const git = gitWith(config);
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  git(['init', '-q'], { cwd: join(dir, 'code/api') });
  git(['remote', 'add', 'origin', 'mine:api'], { cwd: join(dir, 'code/api') });
  const ctx = context(dir, { git });
  expect((await captured(ctx))[0]?.git?.remote).toBe('mine:api');
  expect(await planned(ctx, 'mine:api')).toEqual([]);
});

test('capture leaves a user or token out of an origin URL, and the clone still plans no change', async () => {
  const dir = home();
  const git = gitWith('/dev/null');
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  git(['init', '-q'], { cwd: join(dir, 'code/api') });
  git(['remote', 'add', 'origin', 'https://user:example-live-token@example.com/api.git'], {
    cwd: join(dir, 'code/api'),
  });
  const ctx = context(dir, { git });
  expect((await captured(ctx))[0]?.git?.remote).toBe('https://example.com/api.git');
  expect(await planned(ctx, 'https://example.com/api.git')).toEqual([]);
});

test('capture records no remote for a clone with several origin URLs, so nothing is set up in it', async () => {
  const dir = home();
  const git = gitWith('/dev/null');
  const api = join(dir, 'code/api');
  mkdirSync(api, { recursive: true });
  git(['init', '-q'], { cwd: api });
  git(['remote', 'add', 'origin', 'https://elsewhere.example/api.git'], { cwd: api });
  git(['config', '--add', 'remote.origin.url', 'https://example.com/api.git'], { cwd: api });
  const ctx = context(dir, { git });
  expect((await captured(ctx))[0]?.git?.remote).toBeNull();
  expect((await captured(ctx))[0]?.git?.severalOrigins).toBe(true);
  expect((await planned(ctx, 'https://example.com/api.git')).map((op) => op.id)).toEqual([]);
});

/** The real git over a temporary home, answering for mise too, so a folder with a config plans trust. */
function realContext(dir: string): CaptureContext {
  const mise: ScriptedProgram = (args, options) =>
    args[0] === 'trust'
      ? { code: 0, stdout: `${options?.cwd}: untrusted\n`, stderr: '' }
      : { code: 0, stdout: '{}', stderr: '' };
  return context(dir, { git: gitWith('/dev/null'), mise });
}

/** The changes the planner makes for `repos`, declared under `~/code`, from one capture. */
async function planOf(ctx: CaptureContext, repos: { name: string; remote: string }[]) {
  const observation = await workspaces.capture(ctx);
  const composed = {
    data: { workspaces: { root: '~/code', repos: repos.map((r) => ({ ...r, trust: true })) } },
  };
  const changes = await workspacesPlanner.plan(
    composed as never,
    new Map([['workspaces', { provider: 'workspaces', ...observation }]]),
    ctx.home,
  );
  return { changes, ops: planRun(changes, ['workspaces']).map((op) => op.id) };
}

/** `~/code/api` laid out as `shape`, each with a `mise.toml` that would plan trust for a clone. */
function layout(dir: string, shape: 'clone' | 'bare-in-dot-git' | 'invalid-dot-git-in-parent') {
  const git = gitWith('/dev/null');
  const code = join(dir, 'code');
  const api = join(code, 'api');
  mkdirSync(api, { recursive: true });
  writeFileSync(join(api, 'mise.toml'), '[tools]\nnode = "22"\n');
  if (shape === 'clone') {
    git(['init', '-q'], { cwd: api });
    git(['remote', 'add', 'origin', 'r/api'], { cwd: api });
  } else if (shape === 'bare-in-dot-git') {
    // git searches `api` and finds a bare repository at `.git`: no work tree.
    git(['init', '-q', '--bare', join(api, '.git')], {});
    git(['--git-dir', join(api, '.git'), 'remote', 'add', 'origin', 'r/api'], {});
  } else {
    // `.git` is empty, so git searches upward and reads the parent's origin.
    git(['init', '-q'], { cwd: code });
    git(['remote', 'add', 'origin', 'r/api'], { cwd: code });
    mkdirSync(join(api, '.git'));
  }
}

test('a normal clone is captured as the clone and plans its mise trust', async () => {
  const dir = home();
  layout(dir, 'clone');
  const ctx = realContext(dir);
  expect((await captured(ctx))[0]?.git?.remote).toBe('r/api');
  expect((await planOf(ctx, [{ name: 'api', remote: 'r/api' }])).ops).toEqual([
    'mise.trust:~/code/api',
  ]);
});

test.each(['bare-in-dot-git', 'invalid-dot-git-in-parent'] as const)(
  'a folder that is not the top of a work tree (%s) is not a clone, so nothing is planned for it',
  async (shape) => {
    const dir = home();
    layout(dir, shape);
    const ctx = realContext(dir);
    expect((await captured(ctx))[0]?.git).toBeNull();
    const { changes, ops } = await planOf(ctx, [{ name: 'api', remote: 'r/api' }]);
    expect(ops).toEqual([]);
    expect(changes.map((c) => c.action)).toEqual(['update']);
  },
);

test('one folder the account cannot search is reported, and the others are captured as usual', async () => {
  const dir = home();
  layout(dir, 'clone');
  const locked = join(dir, 'code/locked');
  mkdirSync(locked);
  chmodSync(locked, 0o000);
  try {
    const ctx = realContext(dir);
    expect((await captured(ctx)).map((w) => w.name)).toEqual(['api', 'locked']);
    const { changes, ops } = await planOf(ctx, [
      { name: 'api', remote: 'r/api' },
      { name: 'locked', remote: 'r/locked' },
    ]);
    expect(ops).toEqual(['mise.trust:~/code/api']);
    const row = changes.find((c) => c.item.endsWith('/locked'));
    expect(row?.action).toBe('update');
    expect(row?.detail).toContain('could not be read');
    expect(row?.op).toBeUndefined();
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('a workspace cloned from a local path is captured as that clone, and plans no change', async () => {
  const dir = home();
  const git = gitWith('/dev/null');
  const source = join(dir, 'source');
  mkdirSync(source);
  git(['init', '-q', '-b', 'main'], { cwd: source });
  git(
    [
      '-c',
      'user.name=user',
      '-c',
      'user.email=user@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'one',
    ],
    {
      cwd: source,
    },
  );
  mkdirSync(join(dir, 'code'));
  git(['clone', '-q', '--origin', 'origin', '--', source, join(dir, 'code/api')], {});
  const ctx = context(dir, { git });
  expect((await captured(ctx))[0]?.git?.remote).toBe(source);
  expect(await planned(ctx, source)).toEqual([]);
});

test('capture runs no git in a folder that has no .git entry, and does in a folder whose .git is a file', async () => {
  const dir = home();
  mkdirSync(join(dir, 'code/plain'), { recursive: true });
  mkdirSync(join(dir, 'code/linked'), { recursive: true });
  // A linked work tree keeps a `.git` file, not a folder.
  writeFileSync(join(dir, 'code/linked/.git'), 'gitdir: /elsewhere\n');
  const calls: string[][] = [];
  const git: ScriptedProgram = (args) => {
    calls.push([...args]);
    return cloneOf('r/linked')(args);
  };
  const found = await captured(context(dir, { git }));
  expect(found.map((w) => [w.name, w.git === null ? null : w.git.remote])).toEqual([
    ['linked', 'r/linked'],
    ['plain', null],
  ]);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((args) => args[1]?.endsWith('/code/linked'))).toBe(true);
});

test('capture keeps an origin path that ends in a space as it is', async () => {
  const dir = home();
  workspace(dir, {});
  const ctx = context(dir, { git: cloneOf('/srv/repos/api ') });
  expect((await captured(ctx))[0]?.git?.remote).toBe('/srv/repos/api ');
});
