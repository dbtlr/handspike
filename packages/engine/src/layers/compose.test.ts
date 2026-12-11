import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { Host } from '../fleet/schema.js';
import { compose, layerNames, mergeValue } from './compose.js';

const host: Host = {
  name: 'box',
  os: 'debian',
  roles: ['server'],
  access: 'admin',
  lifecycle: 'long-lived',
  tags: [],
  grants: [],
};

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('layers');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

test('a host composes base, os, roles, then itself', () => {
  expect(layerNames(host)).toEqual(['base', 'os-debian', 'role-server', 'host-box']);
});

test('maps deep-merge and scalars are replaced', () => {
  expect(mergeValue({ a: { b: 1, c: 2 }, d: 'x' }, { a: { c: 3 }, d: 'y' })).toEqual({
    a: { b: 1, c: 3 },
    d: 'y',
  });
});

test('lists union and !name removes', () => {
  expect(mergeValue(['gh', 'mise', 'jq'], ['ripgrep', '!jq', 'gh'])).toEqual([
    'gh',
    'mise',
    'ripgrep',
  ]);
});

test('lists of named entries merge by name', () => {
  expect(
    mergeValue(
      [
        { name: 'handspike', remote: null },
        { name: 'old', remote: 'x' },
      ],
      [{ name: 'handspike', remote: 'git@h:handspike' }, '!old'],
    ),
  ).toEqual([{ name: 'handspike', remote: 'git@h:handspike' }]);
});

test('compose merges YAML across layers and lets a later file replace an earlier one', async () => {
  const dir = repo({
    'layers/base/files/.config/tool/settings.json.yaml': 'theme: dark\nmode: fast\n',
    'layers/host-box/files/.config/tool/settings.json.yaml': 'mode: slow\n',
    'layers/base/files/.config/tool/init.sh': 'base',
    'layers/role-server/files/.config/tool/init.sh': 'server',
  });
  const composed = await compose(dir, host);
  expect(composed.data['files/.config/tool/settings.json']).toEqual({
    theme: 'dark',
    mode: 'slow',
  });
  expect(composed.files.get('files/.config/tool/init.sh')?.layer).toBe('role-server');
  expect(composed.layers.filter((l) => l.present).map((l) => l.name)).toEqual([
    'base',
    'role-server',
    'host-box',
  ]);
});

test('compose refuses a layer document or folder that handspike no longer reads, naming it', async () => {
  for (const path of ['packages.yaml', 'mise.yaml', 'shell/zshrc/50-mise.zsh', 'agents/x.md']) {
    const dir = repo({ [`layers/role-server/${path}`]: 'x: 1\n' });
    await expect(compose(dir, host), path).rejects.toThrow(`layers/role-server/${path}`);
  }
});

test('compose reads the workspaces document, whose root capture still scans', async () => {
  const dir = repo({ 'layers/base/workspaces.yaml': 'root: ~/src\n' });
  expect((await compose(dir, host)).data.workspaces).toEqual({ root: '~/src' });
});

test('compose refuses a workspaces document with more than its root, or a root with a .. part', async () => {
  for (const text of ['root: ~/src\nrepos:\n  - name: app\n', 'root: ~/code/../src\n']) {
    const dir = repo({ 'layers/base/workspaces.yaml': text });
    await expect(compose(dir, host), text).rejects.toThrow('layers/*/workspaces.yaml is invalid');
  }
});
