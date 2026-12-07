import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { maxCaptureScopeFiles } from '@handspike/api/report.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { captureScopeSource, nodeCaptureScope } from './fleet-capture-scope.js';

// A Fleet configuration checkout holding `files`, each path relative to its root.
function checkout(files: Record<string, string>): string {
  const dir = makeScratchDirectory('hub-fleet-scope');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const nodeA = { 'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n' };

test('names the workspace root and the files the layers own, in one fixed order', async () => {
  const dir = checkout({
    ...nodeA,
    'layers/base/files/.gitconfig': '[user]\n',
    'layers/base/files/.zshrc': 'export A=1\n',
    'layers/base/workspaces.yaml': 'root: ~/work\n',
    'layers/host-node-a/files/.config/tmux/tmux.conf': 'set -g mouse on\n',
  });
  expect(await nodeCaptureScope('node-a', dir)).toEqual({
    kind: 'scope',
    scope: {
      files: ['~/.config/tmux/tmux.conf', '~/.gitconfig', '~/.zshrc'],
      workspaceRoot: '~/work',
    },
  });
});

test('a configuration that declares neither names the default root and no files', async () => {
  expect(await nodeCaptureScope('node-a', checkout(nodeA))).toEqual({
    kind: 'scope',
    scope: { files: [], workspaceRoot: '~/workspaces' },
  });
});

test('a Node the checkout does not declare has no scope, and the reason names it', async () => {
  const result = await nodeCaptureScope('node-b', checkout(nodeA));
  expect(result.kind).toBe('none');
  expect(result.kind === 'none' && result.reason).toContain('node-b');
});

test('a configuration that does not read has no scope, and the reason names the file', async () => {
  const result = await nodeCaptureScope(
    'node-a',
    checkout({ ...nodeA, 'layers/base/workspaces.yaml': 'root: [unclosed\n' }),
  );
  expect(result.kind).toBe('none');
  expect(result.kind === 'none' && result.reason).toContain('workspaces.yaml');
});

test('a folder with no fleet at all has no scope and does not throw', async () => {
  const result = await nodeCaptureScope('node-a', checkout({}));
  expect(result.kind).toBe('none');
});

test('a scope past the bounds of an answer is none, with its reason', async () => {
  const many: Record<string, string> = {};
  for (let n = 0; n <= maxCaptureScopeFiles; n += 1) {
    many[`layers/base/files/f${n}`] = 'x';
  }
  const result = await nodeCaptureScope('node-a', checkout({ ...nodeA, ...many }));
  expect(result.kind).toBe('none');
  expect(result.kind === 'none' && result.reason).toContain('bounds');
});

test('the source says why a Node has no scope once for each reason, and not again while it holds', async () => {
  const dir = checkout(nodeA);
  const warnings: string[] = [];
  const source = captureScopeSource({ checkout: dir, warn: (message) => warnings.push(message) });
  const missing = nodeIdentitySchema.parse('node-b');
  expect(await source(missing)).toBeUndefined();
  expect(await source(missing)).toBeUndefined();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('node-b');
  // Another Node has its own reason, and one that has a scope says nothing.
  expect(await source(nodeIdentitySchema.parse('node-c'))).toBeUndefined();
  expect(warnings).toHaveLength(2);
  expect(await source(nodeIdentitySchema.parse('node-a'))).toEqual({
    files: [],
    workspaceRoot: '~/workspaces',
  });
  expect(warnings).toHaveLength(2);
  // A Node that loses its scope is said again, and then not again while the reason holds.
  mkdirSync(join(dir, 'layers/base'), { recursive: true });
  writeFileSync(join(dir, 'layers/base/workspaces.yaml'), 'root: [unclosed\n');
  expect(await source(nodeIdentitySchema.parse('node-a'))).toBeUndefined();
  expect(await source(nodeIdentitySchema.parse('node-a'))).toBeUndefined();
  expect(warnings).toHaveLength(3);
});

test('a lookup that does not settle within the bound gives no scope, says why once, and the next one is asked afresh', async () => {
  const warnings: string[] = [];
  let asked = 0;
  const source = captureScopeSource({
    boundMs: 20,
    checkout: '/unused',
    lookup: async () => {
      asked += 1;
      return Promise.withResolvers<never>().promise;
    },
    warn: (message) => warnings.push(message),
  });
  const nodeId = nodeIdentitySchema.parse('node-a');
  expect(await source(nodeId)).toBeUndefined();
  expect(await source(nodeId)).toBeUndefined();
  expect(asked).toBe(2);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('node-a');
  expect(warnings[0]).toContain('20 ms');
});

test('a Node warned once and then given a scope is warned afresh when the same reason returns', async () => {
  const warnings: string[] = [];
  const answers: Awaited<ReturnType<typeof nodeCaptureScope>>[] = [
    { kind: 'none', reason: 'broken' },
    { kind: 'scope', scope: { files: [], workspaceRoot: '~/w' } },
    { kind: 'none', reason: 'broken' },
  ];
  const source = captureScopeSource({
    checkout: '/unused',
    lookup: async () => answers.shift() ?? { kind: 'none', reason: 'broken' },
    warn: (message) => warnings.push(message),
  });
  const nodeId = nodeIdentitySchema.parse('node-a');
  await source(nodeId);
  await source(nodeId);
  await source(nodeId);
  expect(warnings).toHaveLength(2);
});
