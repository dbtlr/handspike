import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { Host } from '../fleet/schema.js';
import { operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import { installerTool } from '../formulas/installer.js';
import { miseTool } from '../formulas/mise.js';
import { compose } from '../layers/compose.js';
import { plan } from './index.js';
import { miseToolOperation, renderMiseConfig } from './mise.js';
import { planRun } from './run.js';

const host: Host = {
  name: 'mac',
  os: 'darwin',
  roles: [],
  access: 'admin',
  lifecycle: 'long-lived',
  harnesses: ['codex'],
  tags: [],
  grants: [],
};

/** The home folder of the Node a test plans for. */
const nodeHome = '/home/user';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('plan-mise');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

const absent: [string, CaptureOutcome] = [
  'mise',
  { provider: 'mise', status: 'absent', summary: 'mise is not installed' },
];

const codexApp = captured('harness.codex', {
  version: null,
  settings: { values: {} },
  instructions: { exists: false, path: '~/.codex/AGENTS.md' },
  skills: [],
  marketplaces: {},
  plugins: {},
  mcpServers: {},
  extras: { cliOnPath: false },
});

const configId = 'files.file:~/.config/mise/config.toml';
const miseId = 'installer.tool:mise';

test('every mise tool needs the global config and mise itself', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: "22"\n' }), host);
  const changes = await plan(composed, new Map([absent]), ['mise'], nodeHome);
  const node = changes.find((c) => c.item === 'node')?.op;
  expect(node).toEqual(operation(miseTool, { name: 'node', version: '22' }, [configId, miseId]));
});

test('the global config is a files.file operation, replacing the config the plan saw', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: "22"\n' }), host);
  const config = renderMiseConfig(composed);
  const fresh = await plan(composed, new Map([absent]), ['mise'], nodeHome);
  expect(fresh.map((c) => c.op)).toEqual([
    operation(installerTool, { tool: 'mise' }),
    operation(miseTool, { name: 'codex', version: 'latest' }, [configId, miseId]),
    operation(miseTool, { name: 'node', version: '22' }, [configId, miseId]),
    operation(filesFile, { path: '~/.config/mise/config.toml', content: config, replaces: null }),
  ]);
  const old = 'old config';
  const replaced = await plan(
    composed,
    new Map([
      captured('mise', {
        config: { exists: true, sha256: sha256(old), content: old },
        tools: {},
      }),
    ]),
    ['mise'],
    nodeHome,
  );
  expect(replaced.at(-1)?.op).toEqual(
    operation(filesFile, {
      path: '~/.config/mise/config.toml',
      content: config,
      replaces: sha256(old),
    }),
  );
});

test('an outdated latest tool is planned as an update of the same operation', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }), {
    ...host,
    harnesses: [],
  });
  const changes = await plan(
    composed,
    new Map([
      captured('mise', {
        config: { exists: true, sha256: sha256(renderMiseConfig(composed)) },
        tools: { node: [{ requested: 'latest', version: '24.1.0', installed: true }] },
        outdated: { node: { current: '24.1.0', latest: '24.2.0' } },
      }),
    ]),
    ['mise'],
    nodeHome,
  );
  expect(changes.map((c) => [c.action, c.item, c.detail])).toEqual([
    ['update', 'node', '24.1.0 → 24.2.0'],
  ]);
  expect(changes[0]?.op).toEqual(
    operation(miseTool, { name: 'node', version: 'latest' }, [configId, miseId]),
  );
});

test('a harness CLI that mise installs is the same mise.tool operation from either planner, at the version desiredTools gives', async () => {
  const composed = await compose(
    repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }),
    host,
  );
  const observations = new Map([absent, codexApp]);
  const changes = await plan(composed, observations, ['mise', 'harness.codex'], nodeHome);
  const ops = changes.flatMap((c) => (c.item === 'codex' || c.item === 'Codex' ? [c.op] : []));
  const [fromMise, fromHarness] = ops;
  expect(fromMise).toEqual(miseToolOperation(composed, observations, 'codex').op);
  expect(fromHarness).toEqual(fromMise);
  // Both planners gave one operation, so a run holds it once.
  expect(
    planRun(changes, ['mise', 'harness.codex']).filter((o) => o.id === 'mise.tool:codex'),
  ).toHaveLength(1);
});

test('a declared pin for a harness CLI reaches the harness planner through the shared function', async () => {
  const composed = await compose(
    repo({ 'layers/base/mise.yaml': 'tools:\n  codex: "0.5"\n' }),
    host,
  );
  const observations = new Map([
    captured('mise', { config: { exists: false }, tools: {} }),
    codexApp,
  ]);
  const changes = await plan(composed, observations, ['harness.codex'], nodeHome);
  expect(changes[0]?.op).toEqual(
    operation(miseTool, { name: 'codex', version: '0.5' }, [configId, miseId]),
  );
  expect(() => miseToolOperation(composed, observations, 'not-a-tool')).toThrow(/not-a-tool/);
});

test('what the planner found already true is reported, so the run drops those requirements', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: "22"\n' }), {
    ...host,
    harnesses: [],
  });
  const present = captured('mise', {
    config: { exists: true, sha256: sha256(renderMiseConfig(composed)) },
    tools: {},
  });
  const [node] = await plan(composed, new Map([present]), ['mise'], nodeHome);
  expect(node?.satisfied).toEqual([configId, miseId]);
  expect(planRun([node!], ['mise'])).toEqual([
    operation(miseTool, { name: 'node', version: '22' }),
  ]);

  const missing = (await plan(composed, new Map([absent]), ['mise'], nodeHome)).find(
    (c) => c.item === 'node',
  );
  expect(missing?.satisfied).toEqual([]);
});

test('a full run drops the requirements a change reports already true', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: "22"\n' }), {
    ...host,
    harnesses: [],
  });
  const present = captured('mise', {
    config: { exists: true, sha256: sha256(renderMiseConfig(composed)) },
    tools: {},
  });
  expect(planRun(await plan(composed, new Map([present]), undefined, nodeHome))).toEqual([
    operation(miseTool, { name: 'node', version: '22' }),
  ]);
});

test('a run without the mise planner drops the requirements on what it would have produced', async () => {
  const composed = await compose(
    repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }),
    host,
  );
  const changes = await plan(composed, new Map([absent, codexApp]), ['harness.codex'], nodeHome);
  expect(planRun(changes, ['harness.codex']).map((o) => [o.id, o.requires])).toEqual([
    ['mise.tool:codex', []],
  ]);
});

test('a pin that changes from node 20 to 22 with only 20 installed is planned, and one an installed version fits is not', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: "22"\n' }), {
    ...host,
    harnesses: [],
  });
  const config = { exists: true, sha256: sha256(renderMiseConfig(composed)) };
  const only20 = captured('mise', {
    config,
    tools: { node: [{ requested: '20', version: '20.19.0', installed: true }] },
  });
  const changes = await plan(composed, new Map([only20]), ['mise'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.detail])).toEqual([
    ['install', 'node', '22, declared'],
  ]);
  const has22 = captured('mise', {
    config,
    tools: { node: [{ requested: '22', version: '22.4.1', installed: true }] },
  });
  expect(await plan(composed, new Map([has22]), ['mise'], nodeHome)).toEqual([]);
});
