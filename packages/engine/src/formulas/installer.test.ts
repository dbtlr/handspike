import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host as LoomHost } from '@loomcli/core';
import { expect, test } from 'vite-plus/test';

import type { Executor, RunResult } from '../executor/executor.js';
import { localExecutor } from '../executor/local.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { installerTool, miseInstaller } from './installer.js';

const home = () => makeScratchDirectory('installer');

const install = (tool: string) => operation(installerTool, { tool });

const runWith = (executor: Executor, dir: string, ops: Operation[]) =>
  runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    ops,
  );

/** A scripted program that is installed once `installed()` says so: it then reports a version. */
const versioned = (installed: () => boolean) => (): RunResult | undefined =>
  installed() ? { code: 0, stdout: '1.0.0\n', stderr: '' } : undefined;

test('installer.tool is a user formula named for the tool', () => {
  expect(install('mise').id).toBe('installer.tool:mise');
  expect(installerTool.describe({ tool: 'claude' })).toBe('install claude with its own installer');
  expect([installerTool.privilege, installerTool.version]).toEqual(['user', 2]);
});

test('a tool whose program answers is installed, with nothing applied', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, { mise: versioned(() => true) });
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.detail).toBe('already holds');
  expect(executor.calls).toEqual([['mise', '--version']]);
});

test("mise is installed with mise's own installer, run by bash -c, and found afterward", async () => {
  const dir = home();
  let done = false;
  const executor = scriptedExecutor(dir, {
    mise: versioned(() => done),
    '/bin/bash': () => {
      done = true;
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.status).toBe('completed');
  expect(executor.calls).toEqual([
    ['mise', '--version'],
    ['/bin/bash', '-c', miseInstaller],
    ['mise', '--version'],
  ]);
  expect(miseInstaller).toBe('curl -fsSL https://mise.run | sh');
});

test("Claude Code is installed with its adapter's installer, and probed by its CLI", async () => {
  const dir = home();
  let done = false;
  const executor = scriptedExecutor(dir, {
    claude: versioned(() => done),
    '/bin/bash': () => {
      done = true;
      return { code: 0, stdout: '', stderr: '' };
    },
  });
  const [result] = await runWith(executor, dir, [install('claude')]);
  expect(result?.status).toBe('completed');
  expect(executor.calls[1]).toEqual([
    '/bin/bash',
    '-c',
    'curl -fsSL https://claude.ai/install.sh | bash',
  ]);
});

test('an installer that fails fails the operation with what it printed', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    '/bin/bash': () => ({
      code: 22,
      stdout: '',
      stderr: 'curl: (22) The requested URL returned error: 404',
    }),
  });
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('404');
});

test('an installer that leaves the tool missing fails at verify', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    '/bin/bash': () => ({ code: 0, stdout: '', stderr: '' }),
  });
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.status).toBe('failed');
});

test('a tool outside the formula table is an unknown shape: it fails with the known tools, and runs nothing', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    '/bin/bash': () => ({ code: 0, stdout: '', stderr: '' }),
  });
  const [result] = await runWith(executor, dir, [install('rm-everything')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('rm-everything');
  expect(result?.detail).toContain('mise');
  expect(executor.calls).toEqual([]);
});

test('a program that answers with an error is an unknown shape, not a missing tool', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir, {
    mise: () => ({ code: 127, stdout: '', stderr: 'dyld: Library not loaded' }),
    '/bin/bash': () => ({ code: 0, stdout: '', stderr: '' }),
  });
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Library not loaded');
  expect(executor.calls.some(([program]) => program === '/bin/bash')).toBe(false);
});

/** Loom's host as the local executor reads it, with a PATH that does not hold ~/.local/bin. */
function realHost(folder: string, path: string, onInstaller: () => void): LoomHost {
  const handle = processHandle();
  return {
    home: folder,
    env: { PATH: path, HOME: folder },
    spawn: (command, args, options) => {
      if (command === '/bin/bash' && args[0] === '-c') {
        // The installer: stands in for the vendor's script, which puts a program in ~/.local/bin.
        onInstaller();
        return {
          exited: Promise.resolve({
            kind: 'exited',
            code: 0,
            stdout: { text: '' },
            stderr: { text: '' },
          }),
        } as never;
      }
      return handle.spawn(command, args, {
        ...options,
        cwd: options?.cwd ?? folder,
        env: options?.env ?? {},
      });
    },
  } as Partial<LoomHost> as LoomHost;
}

test('mise --version right after the installer runs is found on PATH through ~/.local/bin', async () => {
  const dir = home();
  const bin = join(dir, '.local/bin');
  const executor = localExecutor(
    realHost(dir, '/usr/bin:/bin', () => {
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, 'mise'), '#!/bin/sh\necho "2026.1.0 linux-x64"\n');
      chmodSync(join(bin, 'mise'), 0o755);
    }),
    new AbortController().signal,
  );
  expect(existsSync(join(bin, 'mise'))).toBe(false);
  const [result] = await runWith(executor, dir, [install('mise')]);
  expect(result?.status).toBe('completed');
  expect(result?.detail).toContain('ran');
  expect((await executor.run('mise', ['--version']))?.stdout).toContain('2026.1.0');
});

test('the re-check of a kept installer.tool runs its program offline and never installing', async () => {
  const envs: (Record<string, string> | undefined)[] = [];
  const executor = scriptedExecutor(home(), {
    mise: (_args, options) => {
      envs.push(options?.env);
      return { code: 0, stdout: 'mise 2026.12.0\n', stderr: '' };
    },
  });
  const recorded = recordOf(installerTool, { tool: 'mise' }, { installed: true });
  expect((await recheckOf(installerTool, executor, recorded)).outcome).toBe('holds');
  expect(executor.calls).toEqual([['mise', '--version']]);
  expect(envs).toEqual([expect.objectContaining({ MISE_OFFLINE: '1', MISE_AUTO_INSTALL: '0' })]);
});
