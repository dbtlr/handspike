import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { describeOperation, runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { miseDirTools, miseTrust } from './mise-dir.js';
import { workspaceClone } from './workspace.js';

const home = () => makeScratchDirectory('workspace');

/**
 * The real git, run with the given global config file and no system one. It searches no higher
 * than the scratch root, so a fixture that is not a work tree does not find the handspike checkout
 * the scratch root sits in.
 */
const gitWith =
  (globalConfig: string) =>
  (args: readonly string[], options?: RunOptions): RunResult => {
    const result = spawnSync('git', [...args], {
      cwd: options?.cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: globalConfig,
        GIT_CEILING_DIRECTORIES: scratchRoot,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
      },
    });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };

/** The real git, run with no configuration but its own, so a test sees what git itself prints. */
const realGit = gitWith('/dev/null');

/** A real repository under `dir/<name>` with one commit on `main`, and a `dev` branch. */
function sourceRepo(dir: string, name = 'source'): string {
  const path = join(dir, name);
  mkdirSync(path, { recursive: true });
  for (const args of [
    ['init', '-q', '-b', 'main'],
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'x',
    ],
    ['branch', 'dev'],
  ]) {
    realGit(args, { cwd: path });
  }
  return path;
}

function run(dir: string, ops: Operation[], git = realGit) {
  const executor = scriptedExecutor(dir, { git });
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

const clone = (dir: string, remote: string, branch: string | null = null) =>
  operation(workspaceClone, { dir, remote, branch });

const cloneCalls = (calls: string[][]) => calls.filter(([, command]) => command === 'clone');

test('workspace.clone is a user formula named for the folder', () => {
  const op = clone('~/code/api', 'https://example.com/api.git');
  expect(op.id).toBe('workspace.clone:~/code/api');
  expect(
    workspaceClone.describe({
      dir: '~/code/api',
      remote: 'https://example.com/api.git',
      branch: 'main',
    }),
  ).toBe('git clone -b main https://example.com/api.git ~/code/api');
  expect(workspaceClone.describe({ dir: '~/code/api', remote: 'r/api', branch: null })).toBe(
    'git clone r/api ~/code/api',
  );
  expect([workspaceClone.privilege, workspaceClone.version]).toEqual(['user', 3]);
});

test('a folder that is not there is cloned from the remote, at the declared branch', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const { executor, results } = run(dir, [clone('~/code/api', source, 'dev')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(cloneCalls(executor.calls)).toEqual([
    ['git', 'clone', '--origin', 'origin', '--branch', 'dev', '--', source, join(dir, 'code/api')],
  ]);
  expect(readFileSync(join(dir, 'code/api/.git/HEAD'), 'utf8')).toBe('ref: refs/heads/dev\n');
});

test('a clone names its remote origin, whatever name the account gives new remotes', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const config = join(dir, 'gitconfig');
  writeFileSync(config, '[clone]\n\tdefaultRemoteName = upstream\n');
  const results = await run(dir, [clone('~/code/api', source)], gitWith(config)).results;
  expect(results.map((r) => [r.status, r.detail])).toEqual([['completed', `cloned ${source}`]]);
  expect(realGit(['remote'], { cwd: join(dir, 'code/api') }).stdout).toBe('origin\n');
});

test('a clone with no branch declared takes the remote default', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const { executor, results } = run(dir, [clone('~/code/api', source)]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(cloneCalls(executor.calls)[0]).toEqual([
    'git',
    'clone',
    '--origin',
    'origin',
    '--',
    source,
    join(dir, 'code/api'),
  ]);
});

test('a remote that reads as an option reaches git after --, so git takes it as the remote', async () => {
  const dir = home();
  const marker = join(dir, 'ran');
  const remote = `--upload-pack=touch ${marker}`;
  const { executor, results } = run(dir, [clone('~/code/api', remote)]);
  expect((await results).map((r) => r.status)).toEqual(['failed']);
  expect(cloneCalls(executor.calls)).toEqual([
    ['git', 'clone', '--origin', 'origin', '--', remote, join(dir, 'code/api')],
  ]);
  expect(existsSync(marker)).toBe(false);
});

test('a clone made through a url insteadOf rule holds, since origin is read as git stored it', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const config = join(dir, 'gitconfig');
  writeFileSync(config, `[url "${dir}/"]\n\tinsteadOf = mine:\n`);
  const git = gitWith(config);
  // git rewrites the remote it fetches from, and prints the rewritten one for get-url.
  const first = run(dir, [clone('~/code/api', 'mine:source')], git);
  expect((await first.results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'cloned mine:source'],
  ]);
  expect(git(['remote', 'get-url', 'origin'], { cwd: join(dir, 'code/api') }).stdout).toBe(
    `${source}\n`,
  );
  const again = run(dir, [clone('~/code/api', 'mine:source')], git);
  expect((await again.results).map((r) => r.status)).toEqual(['completed']);
  expect(cloneCalls(again.executor.calls)).toEqual([]);
});

test('a link at the folder to a clone of the remote is followed, and holds', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  await run(dir, [clone('~/real/api', source)]).results;
  mkdirSync(join(dir, 'code'));
  symlinkSync(join(dir, 'real/api'), join(dir, 'code/api'));
  const { executor, results } = run(dir, [clone('~/code/api', source)]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(cloneCalls(executor.calls)).toEqual([]);
});

test('a work tree whose origin is the remote already holds, whatever branch it is on', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  await run(dir, [clone('~/code/api', source)]).results;
  realGit(['checkout', '-q', 'dev'], { cwd: join(dir, 'code/api') });
  const { executor, results } = run(dir, [clone('~/code/api', source, 'main')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(cloneCalls(executor.calls)).toEqual([]);
  expect(readFileSync(join(dir, 'code/api/.git/HEAD'), 'utf8')).toBe('ref: refs/heads/dev\n');
});

test('a work tree whose origin is the full path of a ~/ remote holds, as the planner finds it', async () => {
  const dir = home();
  sourceRepo(dir);
  await run(dir, [clone('~/code/api', join(dir, 'source'))]).results;
  const { executor, results } = run(dir, [clone('~/code/api', '~/source')]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
  expect(cloneCalls(executor.calls)).toEqual([]);
});

test('the .git folder of a clone with the right origin is not the top of a work tree', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  await run(dir, [clone('~/code/api', source)]).results;
  const { executor, results } = run(dir, [clone('~/code/api/.git', source)]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('not the top of a work tree');
  expect(cloneCalls(executor.calls)).toEqual([]);
});

test('a folder inside a work tree is not the top of one, so it is not cloned over', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  await run(dir, [clone('~/code/api', source)]).results;
  mkdirSync(join(dir, 'code/api/sub'));
  const { executor, results } = run(dir, [clone('~/code/api/sub', source)]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('not the top of a work tree');
  expect(cloneCalls(executor.calls)).toEqual([]);
});

test('a work tree of another remote fails, and is left as it is', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const other = sourceRepo(dir, 'other');
  await run(dir, [clone('~/code/api', other)]).results;
  const { executor, results } = run(dir, [clone('~/code/api', source)]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(other);
  expect(cloneCalls(executor.calls)).toEqual([]);
  expect(realGit(['remote', 'get-url', 'origin'], { cwd: join(dir, 'code/api') }).stdout).toBe(
    `${other}\n`,
  );
});

test('a work tree with no origin fails', async () => {
  const dir = home();
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  realGit(['init', '-q'], { cwd: join(dir, 'code/api') });
  const [result] = await run(dir, [clone('~/code/api', 'https://example.com/api.git')]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('origin');
});

test('an origin in the global git config does not make a work tree with none a clone', async () => {
  const dir = home();
  const config = join(dir, 'gitconfig');
  writeFileSync(config, '[remote "origin"]\n\turl = https://example.com/api.git\n');
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  realGit(['init', '-q'], { cwd: join(dir, 'code/api') });
  const [result] = await run(
    dir,
    [clone('~/code/api', 'https://example.com/api.git')],
    gitWith(config),
  ).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('no origin');
});

test('a user or token in an origin URL is not part of the remote, and never reaches a detail', async () => {
  const dir = home();
  for (const [name, origin] of [
    ['same', 'https://user:example-live-token@example.com/api.git'],
    ['other', 'https://example-live-token@elsewhere.example/api.git'],
  ] as const) {
    mkdirSync(join(dir, 'code', name), { recursive: true });
    realGit(['init', '-q'], { cwd: join(dir, 'code', name) });
    realGit(['remote', 'add', 'origin', origin], { cwd: join(dir, 'code', name) });
  }
  const results = await run(dir, [
    clone('~/code/same', 'https://example.com/api.git'),
    clone('~/code/other', 'https://example.com/api.git'),
  ]).results;
  expect(results.map((r) => r.status)).toEqual(['completed', 'failed']);
  expect(results[1]?.detail).toContain('https://elsewhere.example/api.git');
  expect(JSON.stringify(results)).not.toContain('example-live-token');
});

test("an origin that the repository's own config includes from another file is its origin", async () => {
  const dir = home();
  const api = join(dir, 'code/api');
  mkdirSync(api, { recursive: true });
  realGit(['init', '-q'], { cwd: api });
  writeFileSync(
    join(dir, 'origin.inc'),
    '[remote "origin"]\n\turl = https://example.com/api.git\n',
  );
  realGit(['config', '--local', 'include.path', join(dir, 'origin.inc')], { cwd: api });
  const results = await run(dir, [clone('~/code/api', 'https://example.com/api.git')]).results;
  expect(results.map((r) => [r.status, r.detail])).toEqual([['completed', 'already holds']]);
});

test('a work tree with several origin URLs fails: git fetches from the first, whichever is declared', async () => {
  const dir = home();
  const api = join(dir, 'code/api');
  mkdirSync(api, { recursive: true });
  realGit(['init', '-q'], { cwd: api });
  realGit(['remote', 'add', 'origin', 'https://elsewhere.example/api.git'], { cwd: api });
  realGit(['config', '--add', 'remote.origin.url', 'https://example.com/api.git'], { cwd: api });
  const [result] = await run(dir, [clone('~/code/api', 'https://example.com/api.git')]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('several origin URLs');
});

test('an origin whose path holds a line break is one origin, not several', async () => {
  const dir = home();
  const api = join(dir, 'code/api');
  mkdirSync(api, { recursive: true });
  realGit(['init', '-q'], { cwd: api });
  realGit(['remote', 'add', 'origin', '/srv/odd\nname/api.git'], { cwd: api });
  const [result] = await run(dir, [clone('~/code/api', 'https://example.com/api.git')]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).not.toContain('several origin URLs');
  expect(result?.detail).toContain('is a work tree of /srv/odd');
});

test('a user or token in a declared remote never reaches a description or a detail, and git gets it as declared', async () => {
  const dir = home();
  const remote = 'https://example-live-token@example.invalid/api.git';
  const op = clone('~/code/api', remote);
  expect(describeOperation(builtInFormulas, op)).toBe(
    'git clone https://example.invalid/api.git ~/code/api',
  );
  const { executor, results } = run(dir, [op], (args) =>
    args[0] === 'clone'
      ? {
          code: 128,
          stdout: '',
          // git names the URL in its own shorter form, with the token and without the path.
          stderr:
            "fatal: could not read Password for 'https://example-live-token@example.invalid': terminal prompts disabled\n",
        }
      : realGit(args),
  );
  const done = await results;
  expect(cloneCalls(executor.calls)[0]).toContain(remote);
  expect(done[0]?.status).toBe('failed');
  expect(JSON.stringify(done)).not.toContain('example-live-token');
  // A clone that is there holds for a remote declared with a user or token too.
  mkdirSync(join(dir, 'code/held'), { recursive: true });
  realGit(['init', '-q'], { cwd: join(dir, 'code/held') });
  realGit(['remote', 'add', 'origin', 'https://example.invalid/api.git'], {
    cwd: join(dir, 'code/held'),
  });
  const held = await run(dir, [clone('~/code/held', remote)]).results;
  expect(held.map((r) => r.detail)).toEqual(['already holds']);
});

test('a folder that is not a work tree fails, and is left as it is', async () => {
  const dir = home();
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  writeFileSync(join(dir, 'code/api/notes.txt'), 'mine');
  const { executor, results } = run(dir, [clone('~/code/api', 'https://example.com/api.git')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(cloneCalls(executor.calls)).toEqual([]);
  expect(readFileSync(join(dir, 'code/api/notes.txt'), 'utf8')).toBe('mine');
});

test('a file where the folder should be fails, and is left as it is', async () => {
  const dir = home();
  mkdirSync(join(dir, 'code'));
  writeFileSync(join(dir, 'code/api'), 'a file');
  const { executor, results } = run(dir, [clone('~/code/api', 'https://example.com/api.git')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('file');
  expect(executor.calls).toEqual([]);
});

test('a clone that git cannot make fails with what git printed, and what requires it is skipped', async () => {
  const dir = home();
  const missing = join(dir, 'no-such-remote');
  const first = clone('~/code/api', missing);
  const after = operation(workspaceClone, { dir: '~/code/web', remote: missing, branch: null }, [
    first.id,
  ]);
  const results = await run(dir, [first, after]).results;
  expect(results.map((r) => r.status)).toEqual(['failed', 'skipped']);
  expect(results[0]?.detail).toContain('does not exist');
  expect(existsSync(join(dir, 'code/web'))).toBe(false);
});

test('a clone, its trust, and its tools run in order on a repository that holds a mise config', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  writeFileSync(join(source, 'mise.toml'), '[tools]\nnode = "22"\n');
  realGit(['add', 'mise.toml'], { cwd: source });
  realGit(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'config'], {
    cwd: source,
  });
  const at = join(dir, 'code/api');
  let trusted = false;
  let installed = false;
  const mise = (args: readonly string[]): RunResult => {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
    if (args[0] === 'trust' && args.includes('--show')) {
      return ok(`${at}: ${trusted ? 'trusted' : 'untrusted'}\n`);
    }
    if (args[0] === 'trust') {
      trusted = true;
      return ok();
    }
    if (args[0] === 'ls') {
      return ok(
        JSON.stringify({
          node: [
            {
              version: '22',
              requested_version: '22',
              installed,
              source: { path: join(realpathSync(at), 'mise.toml') },
            },
          ],
        }),
      );
    }
    installed = args[0] === 'install' && args[1] === 'node@22';
    return ok();
  };
  const first = clone('~/code/api', source);
  const trust = operation(miseTrust, { dir: '~/code/api' }, [first.id]);
  const tools = operation(miseDirTools, { dir: '~/code/api' }, [trust.id]);
  const executor = scriptedExecutor(dir, { git: realGit, mise });
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [first, trust, tools],
  );
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed', 'completed']);
  expect([trusted, installed]).toEqual([true, true]);
});

test('a clone or a trust whose folder has a .. part fails with the path error, and nothing is run', async () => {
  const dir = home();
  mkdirSync(join(dir, 'a'));
  mkdirSync(join(dir, 'deep/inner'), { recursive: true });
  writeFileSync(join(dir, 'deep/mise.toml'), '[tools]\n');
  symlinkSync('../deep/inner', join(dir, 'a/L'));
  const executor = scriptedExecutor(dir, {
    git: realGit,
    mise: () => ({ code: 0, stdout: '', stderr: '' }),
  });
  const results = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [
      clone('~/a/L/../repo', 'https://example.com/repo.git'),
      operation(miseTrust, { dir: '~/a/L/..' }),
    ],
  );
  for (const result of results) {
    expect(result.status).toBe('failed');
    expect(result.detail).toMatch(/^EINVAL: .* has a \.\. part$/);
  }
  expect(executor.calls).toEqual([]);
  expect(existsSync(join(dir, 'repo'))).toBe(false);
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('workspace.clone keeps its remote without the token it was given, and no branch', () => {
  const recorded = recordOf(
    workspaceClone,
    {
      dir: '~/code/api',
      remote: 'https://user:example-token-value@example.com/api.git',
      branch: 'dev',
    },
    { cloned: true },
  );
  expect(recorded).toEqual({
    dir: '~/code/api',
    remote: 'https://example.com/api.git',
    branch: null,
  });
});

test('workspace.clone holds while the clone is there, and a clone removed by hand has drifted', async () => {
  const dir = home();
  const source = sourceRepo(dir);
  const { executor, results } = run(dir, [clone('~/code/api', source, 'dev')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  const recorded = recordOf(
    workspaceClone,
    { dir: '~/code/api', remote: source, branch: 'dev' },
    { cloned: true },
  );
  expect((await recheckOf(workspaceClone, executor, recorded)).outcome).toBe('holds');
  rmSync(join(dir, 'code/api'), { recursive: true });
  expect((await recheckOf(workspaceClone, executor, recorded)).outcome).toBe('drifted');
});

test('mise.trust and mise.dir-tools re-check with mise offline and never installing', async () => {
  const dir = home();
  mkdirSync(join(dir, 'code/api'), { recursive: true });
  writeFileSync(join(dir, 'code/api/mise.toml'), '[tools]\nnode = "latest"\n');
  const envs: (Record<string, string> | undefined)[] = [];
  const executor = scriptedExecutor(dir, {
    mise: (args, options) => {
      envs.push(options?.env);
      return args[0] === 'trust'
        ? { code: 0, stdout: `${join(dir, 'code/api')}: trusted\n`, stderr: '' }
        : { code: 0, stdout: '{}', stderr: '' };
    },
  });
  const recorded = recordOf(miseTrust, { dir: '~/code/api' }, { configured: true, trusted: true });
  expect((await recheckOf(miseTrust, executor, recorded)).outcome).toBe('holds');
  expect((await recheckOf(miseDirTools, executor, recorded)).outcome).toBe('holds');
  expect(envs).toHaveLength(2);
  expect(envs.every((env) => env?.MISE_OFFLINE === '1' && env.MISE_AUTO_INSTALL === '0')).toBe(
    true,
  );
});
