import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { builtInFormulas } from './index.js';
import { miseTool } from './mise.js';

const home = () => makeScratchDirectory('mise');

/** One version, as `mise ls --json` lists it; a config's pin that is not installed has `installed: false`. */
type Installed = { version: string; requested?: string; installed?: boolean };

/**
 * A scripted mise after the JSON of the real one (`mise ls --json`, `mise outdated --json`):
 * `installed` maps a tool to its installed versions, `outdated` to what `mise outdated` reports.
 * `mise install name@pin` installs the version a pin resolves to (`resolve`), and `mise upgrade`
 * moves a tool to its latest.
 */
function mise(
  installed: Record<string, Installed[]>,
  outdated: Record<string, { current: string | null; latest: string | null }> = {},
  resolve: (pin: string) => string = (pin) => (pin === 'latest' ? '9.0.0' : `${pin}.1.0`),
) {
  return (args: readonly string[]): RunResult => {
    const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });
    const [command, ...rest] = args;
    if (command === 'ls' && args.includes('--json')) {
      return ok(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(installed).map(([name, versions]) => [
              name,
              versions.map((v) => ({
                version: v.version,
                ...(v.requested === undefined ? {} : { requested_version: v.requested }),
                install_path: `/x/${name}/${v.version}`,
                installed: v.installed ?? true,
                active: true,
              })),
            ]),
          ),
        ),
      );
    }
    if (command === 'outdated' && args.includes('--json')) {
      // Real mise prints every field, with `null` for what it does not know.
      return ok(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(outdated).map(([name, o]) => [
              name,
              { name, requested: 'latest', current: o.current, bump: null, latest: o.latest },
            ]),
          ),
        ),
      );
    }
    if (command === 'install') {
      for (const spec of rest) {
        const at = spec.lastIndexOf('@');
        const [name, pin] = [spec.slice(0, at), spec.slice(at + 1)];
        // Installing by hand does not record a request: only a config does.
        installed[name] = [...(installed[name] ?? []), { version: resolve(pin) }];
        delete outdated[name];
      }
      return ok();
    }
    if (command === 'upgrade') {
      for (const name of rest) {
        installed[name] = [{ version: outdated[name]?.latest ?? '9.0.0', requested: 'latest' }];
        delete outdated[name];
      }
      return ok();
    }
    return { code: 1, stdout: '', stderr: `mise: unknown command ${command}` };
  };
}

function run(dir: string, programs: ReturnType<typeof mise>, ops: Operation[]) {
  const executor = scriptedExecutor(dir, { mise: programs });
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

const tool = (name: string, version: string) => operation(miseTool, { name, version });

test('mise.tool is a user formula named for the tool', () => {
  expect(tool('node', '22').id).toBe('mise.tool:node');
  expect(tool('npm:skills', 'latest').id).toBe('mise.tool:npm:skills');
  expect(miseTool.describe({ name: 'node', version: '22' })).toBe('mise install node@22');
  expect(miseTool.describe({ name: 'node', version: 'latest' })).toBe('mise latest node');
  expect([miseTool.privilege, miseTool.version]).toEqual(['user', 2]);
});

test('a tool that is not installed is installed at its version', async () => {
  const dir = home();
  const { executor, results } = run(dir, mise({}), [tool('node', '22')]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls.filter(([, command]) => command === 'install')).toEqual([
    ['mise', 'install', 'node@22'],
  ]);
});

test('a pin that changes from node 20 to 22 with only 20 installed fails the check, so it applies', async () => {
  const dir = home();
  const installed = { node: [{ version: '20.19.0', requested: '20' }] };
  const { executor, results } = run(dir, mise(installed), [tool('node', '22')]);
  const [result] = await results;
  expect(result?.status).toBe('completed');
  expect(result?.detail).not.toBe('already holds');
  expect(executor.calls).toContainEqual(['mise', 'install', 'node@22']);
  expect(installed.node.map((v) => v.version)).toEqual(['20.19.0', '22.1.0']);
});

test('a pin that an installed version satisfies holds, with nothing applied', async () => {
  const dir = home();
  const { executor, results } = run(dir, mise({ node: [{ version: '22.4.1' }] }), [
    tool('node', '22'),
  ]);
  expect((await results)[0]?.detail).toBe('already holds');
  expect(executor.calls.filter(([, command]) => command === 'install')).toEqual([]);
});

test('a pin does not match a version that only starts with the same digits', () => {
  const found = { installed: [{ version: '220.0.0', requested: null }], outdated: null };
  expect(miseTool.check({ name: 'node', version: '22' }, found, '/h')).toBe(false);
  expect(
    miseTool.check(
      { name: 'node', version: '22' },
      { installed: [{ version: '22.0.0', requested: null }], outdated: null },
      '/h',
    ),
  ).toBe(true);
});

test('a full-version pin holds on that exact version, with no request recorded', async () => {
  const dir = home();
  const [result] = await run(dir, mise({ bun: [{ version: '1.4.5' }] }), [tool('bun', '1.4.5')])
    .results;
  expect(result?.detail).toBe('already holds');
});

test('a pinned version mise lists but has not installed is installed', async () => {
  const dir = home();
  const listed = { node: [{ version: '22.23.2', requested: '22', installed: false }] };
  const { executor, results } = run(dir, mise(listed), [tool('node', '22')]);
  expect((await results)[0]?.status).toBe('completed');
  expect(executor.calls.filter(([, c]) => c === 'install')).toEqual([
    ['mise', 'install', 'node@22'],
  ]);
});

test('a latest tool mise outdated lists as not installed, with current null, is installed', async () => {
  const dir = home();
  const { executor, results } = run(dir, mise({}, { codex: { current: null, latest: '1.8.2' } }), [
    tool('codex', 'latest'),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(executor.calls.filter(([, c]) => c === 'install' || c === 'upgrade')).toEqual([
    ['mise', 'install', 'codex@latest'],
  ]);
});

test('an installed latest tool holds while mise outdated lists another tool with current null', async () => {
  const dir = home();
  const [result] = await run(
    dir,
    mise(
      { codex: [{ version: '1.8.2', requested: 'latest' }] },
      { jq: { current: null, latest: '1.8.1' } },
    ),
    [tool('codex', 'latest')],
  ).results;
  expect(result?.detail).toBe('already holds');
});

test('a version mise reports as requested, such as lts, counts as installed', async () => {
  const dir = home();
  const [result] = await run(dir, mise({ node: [{ version: '24.1.0', requested: 'lts' }] }), [
    tool('node', 'lts'),
  ]).results;
  expect(result?.detail).toBe('already holds');
});

test('latest holds when the tool is installed and not outdated, and upgrades when it is outdated', async () => {
  const dir = home();
  const upToDate = run(dir, mise({ just: [{ version: '1.59.0', requested: 'latest' }] }), [
    tool('just', 'latest'),
  ]);
  expect((await upToDate.results)[0]?.detail).toBe('already holds');
  expect(upToDate.executor.calls.filter(([, c]) => c === 'install' || c === 'upgrade')).toEqual([]);

  const old = run(
    dir,
    mise(
      { just: [{ version: '1.58.0', requested: 'latest' }] },
      { just: { current: '1.58.0', latest: '1.59.0' } },
    ),
    [tool('just', 'latest')],
  );
  expect((await old.results)[0]?.status).toBe('completed');
  expect(old.executor.calls.filter(([, c]) => c === 'install' || c === 'upgrade')).toEqual([
    ['mise', 'upgrade', 'just'],
  ]);
});

test('a pinned tool that is outdated is left alone, since only latest follows releases', async () => {
  const dir = home();
  const [result] = await run(
    dir,
    mise(
      { node: [{ version: '22.1.0', requested: '22' }] },
      { node: { current: '22.1.0', latest: '22.9.0' } },
    ),
    [tool('node', '22')],
  ).results;
  expect(result?.detail).toBe('already holds');
});

test('installs and upgrades of several tools are batched, as one install call and one upgrade call', async () => {
  const dir = home();
  const { executor, results } = run(
    dir,
    mise(
      {
        just: [{ version: '1.58.0', requested: 'latest' }],
        bun: [{ version: '1.4.0', requested: 'latest' }],
      },
      {
        just: { current: '1.58.0', latest: '1.59.0' },
        bun: { current: '1.4.0', latest: '1.4.5' },
      },
    ),
    [
      tool('node', '22'),
      tool('just', 'latest'),
      tool('codex', 'latest'),
      tool('bun', 'latest'),
      tool('go', '1.24'),
    ],
  );
  expect((await results).map((r) => r.status)).toEqual([
    'completed',
    'completed',
    'completed',
    'completed',
    'completed',
  ]);
  expect(executor.calls.filter(([, c]) => c === 'install' || c === 'upgrade')).toEqual([
    ['mise', 'install', 'node@22', 'codex@latest', 'go@1.24'],
    ['mise', 'upgrade', 'just', 'bun'],
  ]);
  // Each read is shared: one `mise ls` and one `mise outdated` for the probes, and again to verify.
  expect(executor.calls.filter(([, c]) => c === 'ls')).toHaveLength(2);
  expect(executor.calls.filter(([, c]) => c === 'outdated')).toHaveLength(2);
});

test('a tool whose install does not leave it installed fails alone, and the others complete', async () => {
  const dir = home();
  const [good, bad] = await run(
    dir,
    mise({}, {}, (pin) => (pin === '99' ? '98.0.0' : `${pin}.0.0`)),
    [tool('node', '22'), tool('go', '99')],
  ).results;
  expect(good?.status).toBe('completed');
  expect(bad?.status).toBe('failed');
});

test('a mise that fails to install fails the operation with what it printed', async () => {
  const dir = home();
  const failing = (args: readonly string[]): RunResult =>
    args[0] === 'install'
      ? { code: 1, stdout: '', stderr: 'mise ERROR no version of node matches 99' }
      : mise({})(args);
  const [result] = await run(dir, failing, [tool('node', '99')]).results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('no version of node matches 99');
});

test('mise that is not installed fails the operation', async () => {
  const dir = home();
  const executor = scriptedExecutor(dir);
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [tool('node', '22')],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('mise is not installed');
});

test('output the probe does not recognize fails with what it found, and nothing is applied', async () => {
  const dir = home();
  const odd = (args: readonly string[]): RunResult =>
    args[0] === 'ls'
      ? { code: 0, stdout: '["not", "a", "record"]', stderr: '' }
      : { code: 0, stdout: '{}', stderr: '' };
  const { executor, results } = run(dir, odd, [tool('node', '22')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('not a record');
  expect(executor.calls.some(([, c]) => c === 'install')).toBe(false);

  const broken = run(
    dir,
    (args) =>
      args[0] === 'ls'
        ? { code: 2, stdout: '', stderr: 'mise ERROR config is invalid' }
        : { code: 0, stdout: '{}', stderr: '' },
    [tool('node', '22')],
  );
  const [failed] = await broken.results;
  expect(failed?.status).toBe('failed');
  expect(failed?.detail).toContain('config is invalid');
  expect(broken.executor.calls.some(([, c]) => c === 'install')).toBe(false);

  const garbled = run(
    dir,
    (args) => ({ code: 0, stdout: args[0] === 'ls' ? 'oops' : '{}', stderr: '' }),
    [tool('node', '22')],
  );
  expect((await garbled.results)[0]?.status).toBe('failed');
});

test('mise runs in the home folder', async () => {
  const dir = home();
  const seen: (string | undefined)[] = [];
  const spy = (args: readonly string[], options?: { cwd?: string | undefined }): RunResult => {
    seen.push(options?.cwd);
    return mise({})(args);
  };
  await run(dir, spy, [tool('node', '22')]).results;
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set([dir]));
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

test('mise.tool at `latest` keeps the highest version it reached as its pin; a pinned tool keeps its pin', () => {
  const found = {
    installed: [
      { version: '1.10.0', requested: null },
      { version: '1.9.2', requested: 'latest' },
    ],
    outdated: null,
  };
  expect(recordOf(miseTool, { name: 'bun', version: 'latest' }, found)).toEqual({
    name: 'bun',
    version: '1.10.0',
  });
  expect(recordOf(miseTool, { name: 'node', version: '22' }, found)).toEqual({
    name: 'node',
    version: '22',
  });
});

test('mise.tool: a version that semver cannot order falls back to the last mise lists', () => {
  const found = {
    installed: [
      { version: 'nightly', requested: null },
      { version: '1.2.0', requested: null },
    ],
    outdated: null,
  };
  expect(recordOf(miseTool, { name: 'rust', version: 'latest' }, found)).toEqual({
    name: 'rust',
    version: '1.2.0',
  });
});

test('mise.tool: a newer release is not drift, and the re-check runs mise offline with no `mise outdated`', async () => {
  const installed = { bun: [{ version: '1.2.0' }] };
  const seen: (Record<string, string> | undefined)[] = [];
  const scripted = mise(installed, { bun: { current: '1.2.0', latest: '1.3.0' } });
  const executor = scriptedExecutor(home(), {
    mise: (args, options) => {
      seen.push(options?.env);
      return scripted(args);
    },
  });
  const recorded = recordOf(
    miseTool,
    { name: 'bun', version: 'latest' },
    {
      installed: [{ version: '1.2.0', requested: null }],
      outdated: null,
    },
  );
  expect((await recheckOf(miseTool, executor, recorded)).outcome).toBe('holds');
  expect(executor.calls.some((c) => c.includes('outdated'))).toBe(false);
  expect(seen.every((env) => env?.MISE_OFFLINE === '1' && env.MISE_AUTO_INSTALL === '0')).toBe(
    true,
  );
});

test('mise.tool: the version reached uninstalled by hand has drifted, even with a newer one there', async () => {
  const installed: Record<string, Installed[]> = { bun: [{ version: '1.3.0' }] };
  const executor = scriptedExecutor(home(), { mise: mise(installed) });
  const recorded = recordOf(
    miseTool,
    { name: 'bun', version: 'latest' },
    {
      installed: [{ version: '1.2.0', requested: null }],
      outdated: null,
    },
  );
  expect((await recheckOf(miseTool, executor, recorded)).outcome).toBe('drifted');
});
