import { expect, test } from 'bun:test';
/// <reference types="bun" />
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import type { Host } from '../fleet/schema.js';
import { compose, layerNames, mergeValue } from './compose.js';

const host: Host = {
  name: 'box',
  os: 'debian',
  roles: ['server'],
  access: 'admin',
  lifecycle: 'long-lived',
  harnesses: [],
  tags: [],
};

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'handspike-layers-'));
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
    'layers/base/mise.yaml': 'tools:\n  node: latest\n  python: latest\n',
    'layers/host-box/mise.yaml': 'tools:\n  node: "22"\n',
    'layers/base/shell/zshrc/50-mise.zsh': 'base',
    'layers/role-server/shell/zshrc/50-mise.zsh': 'server',
  });
  const composed = await compose(dir, host);
  expect(composed.data.mise).toEqual({ tools: { node: '22', python: 'latest' } });
  expect(composed.files.get('shell/zshrc/50-mise.zsh')?.layer).toBe('role-server');
  expect(composed.layers.filter((l) => l.present).map((l) => l.name)).toEqual([
    'base',
    'role-server',
    'host-box',
  ]);
});
