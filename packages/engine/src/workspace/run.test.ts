import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import type { Run } from './github.js';
import { observe } from './run.js';
import type { NewWorkspace } from './steps.js';

test('observe reads the origin as git stored it, not after a url insteadOf rule rewrites it', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'handspike-observe-')));
  const config = join(home, 'gitconfig');
  writeFileSync(config, `[url "https://example.com/"]\n\tinsteadOf = mine:\n`);
  const run: Run = async (program, args, options) => {
    const result = spawnSync(program, [...args], {
      cwd: options?.cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' },
    });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const dir = join(home, 'code/api');
  mkdirSync(dir, { recursive: true });
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['remote', 'add', 'origin', 'mine:api'], { cwd: dir });
  const ws: NewWorkspace = {
    name: 'api',
    dir,
    github: null,
    t3: null,
    templates: [],
    tools: [],
    data: {},
  };
  const seen = await observe(run, home, join(home, 'repo'), ws);
  expect(seen.origin).toBe('mine:api');
});

test('observe leaves a user or token out of the origin, and reads several origin URLs as none', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'handspike-observe-')));
  const run: Run = async (program, args, options) => {
    const result = spawnSync(program, [...args], {
      cwd: options?.cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    });
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const dir = join(home, 'code/api');
  mkdirSync(dir, { recursive: true });
  await run('git', ['init', '-q'], { cwd: dir });
  await run(
    'git',
    ['remote', 'add', 'origin', 'https://user:example-live-token@github.com/org-a/api.git'],
    { cwd: dir },
  );
  const ws: NewWorkspace = {
    name: 'api',
    dir,
    github: null,
    t3: null,
    templates: [],
    tools: [],
    data: {},
  };
  expect((await observe(run, home, join(home, 'repo'), ws)).origin).toBe(
    'https://github.com/org-a/api.git',
  );
  await run('git', ['config', '--add', 'remote.origin.url', 'https://github.com/org-b/api.git'], {
    cwd: dir,
  });
  expect((await observe(run, home, join(home, 'repo'), ws)).origin).toBeNull();
});
