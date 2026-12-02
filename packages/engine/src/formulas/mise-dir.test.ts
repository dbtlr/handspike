import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { miseDirTools, miseTrust } from './mise-dir.js';

const home = () => makeScratchDirectory('mise-dir');

/** A workspace folder `~/code/api` under the home, with the given files in it. */
function workspace(dir: string, files: Record<string, string> = {}): string {
  const path = join(dir, 'code/api');
  mkdirSync(path, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(path, name), content);
  }
  return path;
}

/** One tool a config requests, as `mise ls --current --json` lists it. */
type Tool = {
  name: string;
  requested: string;
  installed: boolean;
  /** The config file that requests it. */
  source: string;
};

type MiseState = {
  /** What `mise trust --show` says of each folder, by absolute path. */
  trust: Record<string, string>;
  tools: Tool[];
};

/**
 * A scripted mise after the real one (2026.11): `trust --show` lists the folder and its parents,
 * one `<path>: <status>` per line with the home written `~`; `trust --yes` trusts the working
 * folder; `ls --current --json` lists what every config in use requests, global config included;
 * `install <name>@<version>…` installs what is named, and a bare `install` installs everything in
 * use.
 */
function mise(dir: string, state: MiseState) {
  const abbreviate = (path: string) =>
    path.startsWith(`${dir}/`) ? `~${path.slice(dir.length)}` : path;
  return (args: readonly string[], options?: RunOptions): RunResult => {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
    const cwd = options?.cwd ?? '';
    const [command, ...rest] = args;
    if (command === 'trust' && args.includes('--show')) {
      return ok(
        [
          `${abbreviate(join(cwd, '..'))}: trusted`,
          `${abbreviate(cwd)}: ${state.trust[cwd] ?? 'trusted'}`,
        ]
          .map((line) => `${line}\n`)
          .join(''),
      );
    }
    if (command === 'trust' && args.includes('--yes')) {
      state.trust[cwd] = 'trusted';
      return ok(`mise trusted ${abbreviate(cwd)}\n`);
    }
    if (command === 'ls' && args.includes('--current') && args.includes('--json')) {
      if (state.trust[cwd] === 'untrusted') {
        return { code: 1, stdout: '', stderr: 'mise error: untrusted config' };
      }
      const byName: Record<string, unknown[]> = {};
      for (const tool of state.tools) {
        (byName[tool.name] ??= []).push({
          version: tool.installed ? `${tool.requested}.1.0` : tool.requested,
          requested_version: tool.requested,
          installed: tool.installed,
          active: true,
          source: { type: 'mise.toml', path: tool.source },
        });
      }
      return ok(JSON.stringify(byName));
    }
    if (command === 'install') {
      const wanted = rest.length === 0 ? null : new Set(rest);
      for (const tool of state.tools) {
        if (wanted === null || wanted.has(`${tool.name}@${tool.requested}`)) {
          tool.installed = true;
        }
      }
      return ok();
    }
    return { code: 1, stdout: '', stderr: `mise: unknown command ${command}` };
  };
}

function run(dir: string, program: ReturnType<typeof mise> | undefined, ops: Operation[]) {
  const executor = scriptedExecutor(dir, program === undefined ? {} : { mise: program });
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

const trust = (dir = '~/code/api') => operation(miseTrust, { dir });
const dirTools = (dir = '~/code/api', requires: string[] = []) =>
  operation(miseDirTools, { dir }, requires);
const miseCalls = (calls: string[][], command: string) =>
  calls.filter(([, name]) => name === command);

test('mise.trust and mise.dir-tools are user formulas named for the folder', () => {
  expect(trust().id).toBe('mise.trust:~/code/api');
  expect(dirTools().id).toBe('mise.dir-tools:~/code/api');
  expect(miseTrust.describe({ dir: '~/code/api' })).toBe('mise trust ~/code/api');
  expect(miseDirTools.describe({ dir: '~/code/api' })).toBe(
    'mise install the tools ~/code/api asks for',
  );
  expect([miseTrust.privilege, miseTrust.version]).toEqual(['user', 2]);
  expect([miseDirTools.privilege, miseDirTools.version]).toEqual(['user', 2]);
});

test('a folder with no mise config of its own holds, and mise is never run', async () => {
  const dir = home();
  workspace(dir);
  const { executor, results } = run(dir, undefined, [trust()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls).toEqual([]);
});

test('an untrusted config is trusted in its own folder, and a trusted one is left', async () => {
  const dir = home();
  const path = workspace(dir, { 'mise.toml': '[tools]\nnode = "22"\n' });
  const state: MiseState = { trust: { [path]: 'untrusted' }, tools: [] };
  const first = run(dir, mise(dir, state), [trust()]);
  expect((await first.results).map((r) => r.status)).toEqual(['completed']);
  expect(miseCalls(first.executor.calls, 'trust').filter((c) => c.includes('--yes'))).toEqual([
    ['mise', 'trust', '--yes'],
  ]);
  const again = run(dir, mise(dir, state), [trust()]);
  expect((await again.results).map((r) => r.status)).toEqual(['completed']);
  expect(miseCalls(again.executor.calls, 'trust').filter((c) => c.includes('--yes'))).toEqual([]);
});

test('a .tool-versions file is a mise config of its own', async () => {
  const dir = home();
  const path = workspace(dir, { '.tool-versions': 'node 22\n' });
  const state: MiseState = { trust: { [path]: 'untrusted' }, tools: [] };
  const { results } = run(dir, mise(dir, state), [trust()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(state.trust[path]).toBe('trusted');
});

test('a trust status the formula does not know fails, and nothing is trusted', async () => {
  const dir = home();
  const path = workspace(dir, { 'mise.toml': '' });
  const state: MiseState = { trust: { [path]: 'ignored' }, tools: [] };
  const { executor, results } = run(dir, mise(dir, state), [trust()]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('ignored');
  expect(miseCalls(executor.calls, 'trust').filter((c) => c.includes('--yes'))).toEqual([]);
});

test('a folder that mise does not list fails, since trust there is a guess', async () => {
  const dir = home();
  workspace(dir, { 'mise.toml': '' });
  const silent = (): RunResult => ({ code: 0, stdout: '~: trusted\n', stderr: '' });
  const { results } = run(dir, silent, [trust()]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain(join(dir, 'code/api'));
});

test('a config with mise not installed fails', async () => {
  const dir = home();
  workspace(dir, { 'mise.toml': '' });
  const [result] = await run(dir, undefined, [trust()]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('mise is not installed');
});

test('a workspace with no mise config completes mise.dir-tools with nothing applied', async () => {
  const dir = home();
  workspace(dir);
  const path = join(realpathSync(dir), 'code/api');
  // A global tool that is missing must not be installed on this folder's account.
  const state: MiseState = {
    trust: {},
    tools: [
      { name: 'node', requested: '22', installed: false, source: join(path, '../../global.toml') },
    ],
  };
  const { executor, results } = run(dir, mise(dir, state), [
    trust(),
    dirTools('~/code/api', [trust().id]),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(miseCalls(executor.calls, 'install')).toEqual([]);
  expect(state.tools[0]?.installed).toBe(false);
});

test('only the tools its own config requests are installed, by name, never a bare install', async () => {
  const dir = home();
  const path = workspace(dir, { 'mise.toml': '[tools]\nnode = "22"\n' });
  const own = join(realpathSync(path), 'mise.toml');
  const state: MiseState = {
    trust: {},
    tools: [
      { name: 'node', requested: '22', installed: false, source: own },
      { name: 'bun', requested: '1', installed: false, source: join(dir, 'mise.toml') },
      {
        name: 'jq',
        requested: '1',
        installed: false,
        source: join(dir, '.config/mise/config.toml'),
      },
      { name: 'go', requested: '1', installed: true, source: own },
    ],
  };
  const { executor, results } = run(dir, mise(dir, state), [dirTools()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(miseCalls(executor.calls, 'install')).toEqual([['mise', 'install', 'node@22']]);
  expect(state.tools.map((t) => t.installed)).toEqual([true, false, false, true]);
});

test('a folder whose own tools are all installed holds, whatever the parents lack', async () => {
  const dir = home();
  const path = workspace(dir, { 'mise.toml': '[tools]\nnode = "22"\n' });
  const state: MiseState = {
    trust: {},
    tools: [
      {
        name: 'node',
        requested: '22',
        installed: true,
        source: join(realpathSync(path), 'mise.toml'),
      },
      { name: 'bun', requested: '1', installed: false, source: join(dir, 'mise.toml') },
    ],
  };
  const { executor, results } = run(dir, mise(dir, state), [dirTools()]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(miseCalls(executor.calls, 'install')).toEqual([]);
});

test('mise.dir-tools is skipped when the trust it requires fails', async () => {
  const dir = home();
  const path = workspace(dir, { 'mise.toml': '' });
  const state: MiseState = { trust: { [path]: 'ignored' }, tools: [] };
  const { executor, results } = run(dir, mise(dir, state), [
    trust(),
    dirTools('~/code/api', [trust().id]),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['failed', 'skipped']);
  expect(miseCalls(executor.calls, 'install')).toEqual([]);
});

test('mise printing something that is not tools fails mise.dir-tools untouched', async () => {
  const dir = home();
  workspace(dir, { 'mise.toml': '' });
  const odd = (): RunResult => ({ code: 0, stdout: '["node"]', stderr: '' });
  const { executor, results } = run(dir, odd, [dirTools()]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(miseCalls(executor.calls, 'install')).toEqual([]);
});
