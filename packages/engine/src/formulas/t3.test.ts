import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { t3Project } from './t3.js';

const home = () => makeScratchDirectory('t3');

/** Puts a file where the T3 Code app installs its program, and gives the path it is run at. */
function installT3(dir: string): string {
  mkdirSync(join(dir, '.t3/bin'), { recursive: true });
  writeFileSync(join(dir, '.t3/bin/t3'), '');
  return join(dir, '.t3/bin/t3');
}

/**
 * A scripted t3 after the real one: it has no project list, so `thread list --project <dir>`
 * answers for a project and fails with "No T3 Code project matches" for a folder that is none;
 * `project add <dir> --title <title>` makes one. With `down`, its server is stopped.
 */
function t3(projects: Map<string, string>, down = false) {
  return (args: readonly string[]): RunResult => {
    const [command, sub] = args;
    if (down) {
      return { code: 1, stdout: '', stderr: 'Could not reach the T3 Code server' };
    }
    if (command === 'thread' && sub === 'list') {
      const project = args[args.indexOf('--project') + 1] ?? '';
      return projects.has(project)
        ? { code: 0, stdout: '[]', stderr: '' }
        : { code: 1, stdout: '', stderr: `No T3 Code project matches ${project}` };
    }
    if (command === 'project' && sub === 'add') {
      projects.set(args[2] ?? '', args[args.indexOf('--title') + 1] ?? '');
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 2, stdout: '', stderr: `unknown command ${command}` };
  };
}

function run(dir: string, programs: Record<string, ReturnType<typeof t3>>, ops: Operation[]) {
  const executor = scriptedExecutor(dir, programs);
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

const project = (requires: string[] = []) =>
  operation(t3Project, { dir: '~/code/api', title: 'api' }, requires);
const adds = (calls: string[][]) => calls.filter(([, command]) => command === 'project');

test('t3.project is a user formula named for the folder', () => {
  expect(project().id).toBe('t3.project:~/code/api');
  expect(t3Project.describe({ dir: '~/code/api', title: 'api' })).toBe(
    't3 project add ~/code/api --title api',
  );
  expect([t3Project.privilege, t3Project.version]).toEqual(['user', 1]);
});

test('its inputs cannot name a program', () => {
  expect(() =>
    operation(t3Project, { dir: '~/code/api', title: 'api', program: '/bin/sh' } as never),
  ).toThrow();
});

test('a folder that is not a T3 Code project is added with the T3 program the app installed', async () => {
  const dir = home();
  const program = installT3(dir);
  const projects = new Map<string, string>();
  const { executor, results } = run(dir, { [program]: t3(projects) }, [project()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(adds(executor.calls)).toEqual([
    [program, 'project', 'add', join(dir, 'code/api'), '--title', 'api'],
  ]);
  expect(projects.get(join(dir, 'code/api'))).toBe('api');
});

test('a link where the app installs its program is followed to the program', async () => {
  const dir = home();
  mkdirSync(join(dir, 'apps'));
  writeFileSync(join(dir, 'apps/t3'), '');
  mkdirSync(join(dir, '.t3/bin'), { recursive: true });
  symlinkSync(join(dir, 'apps/t3'), join(dir, '.t3/bin/t3'));
  const program = join(dir, '.t3/bin/t3');
  const projects = new Map<string, string>();
  const { results } = run(dir, { [program]: t3(projects) }, [project()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(projects.get(join(dir, 'code/api'))).toBe('api');
});

test('a folder that is already a project is left as it is', async () => {
  const dir = home();
  const program = installT3(dir);
  const projects = new Map([[join(dir, 'code/api'), 'another name']]);
  const { executor, results } = run(dir, { [program]: t3(projects) }, [project()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(adds(executor.calls)).toEqual([]);
  expect(projects.get(join(dir, 'code/api'))).toBe('another name');
});

test('a T3 server that cannot say fails, and adds nothing', async () => {
  const dir = home();
  const program = installT3(dir);
  const projects = new Map<string, string>();
  const { executor, results } = run(dir, { [program]: t3(projects, true) }, [project()]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Could not reach the T3 Code server');
  expect(adds(executor.calls)).toEqual([]);
});

test('a Node without the T3 program fails, and nothing runs', async () => {
  const dir = home();
  const { executor, results } = run(dir, {}, [project()]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('~/.t3/bin/t3');
  expect(executor.calls).toEqual([]);
});

test('a project is skipped when the clone it requires failed', async () => {
  const dir = home();
  const program = installT3(dir);
  const clone = operation(builtInFormulas.get('workspace.clone')!, {
    dir: '~/code/api',
    remote: join(dir, 'no-such-remote'),
    branch: null,
  });
  const { executor, results } = run(
    dir,
    { [program]: t3(new Map()), git: () => ({ code: 128, stdout: '', stderr: 'fatal' }) },
    [clone, project([clone.id])],
  );
  expect((await results).map((r) => r.status)).toEqual(['failed', 'skipped']);
  expect(adds(executor.calls)).toEqual([]);
});
