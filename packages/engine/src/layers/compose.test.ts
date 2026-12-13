import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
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

test('a removal decodes the name, while the name field itself stays literal', () => {
  const base = mergeValue(undefined, [{ name: 'important' }, { name: '!important' }]);
  expect(mergeValue(base, ['!!!important'])).toEqual([{ name: 'important' }]);
  expect(mergeValue(base, ['!important'])).toEqual([{ name: '!important' }]);
});

test('a new named entry composes its own lists before another entry extends it', () => {
  const first = mergeValue(undefined, {
    profiles: [
      { name: 'main', fonts: ['mono', 'mono', '!unused'], theme: 'light' },
      { name: 'main', theme: 'dark' },
    ],
  });
  expect(first).toEqual({ profiles: [{ name: 'main', fonts: ['mono'], theme: 'dark' }] });
});

test('lists inside unnamed entries compose before the outer list takes their union', () => {
  expect(
    mergeValue(undefined, {
      groups: [{ tools: ['find', 'find', '!unused'] }, { tools: ['find'] }],
    }),
  ).toEqual({ groups: [{ tools: ['find'] }] });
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

test.each([
  ['layers', 'elsewhere'],
  ['layers/base', 'elsewhere/base'],
  ['layers/base/files', 'elsewhere/base/files'],
  ['layers/base/files/sub', 'elsewhere/base/files'],
  ['layers/base/files/item', 'elsewhere/base/files/item'],
  ['layers/base/files.yaml', 'elsewhere/base/files.yaml'],
  ['layers/base/files/settings.json.yaml', 'elsewhere/base/files.yaml'],
  ['layers/base/files/dangling', 'missing'],
  ['layers/base/files/.gitkeep', 'missing'],
])('refuses a source link at %s even inside the checkout', async (path, target) => {
  const dir = repo({
    'elsewhere/base/files/item': 'text',
    'elsewhere/base/files.yaml': '"~/declared": {link: "~/missing"}',
  });
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  symlinkSync(join(dir, target), join(dir, path));
  await expect(compose(dir, host)).rejects.toThrow(`${path} is invalid: symbolic link`);
});

test('compose refuses a layer document or folder that handspike no longer reads, naming it', async () => {
  for (const path of ['packages.yaml', 'mise.yaml', 'shell/zshrc/50-mise.zsh', 'agents/x.md']) {
    const dir = repo({ [`layers/role-server/${path}`]: 'x: 1\n' });
    await expect(compose(dir, host), path).rejects.toThrow(`layers/role-server/${path}`);
  }
});

test('compose refuses a workspaces document, saying to remove it, since nothing reads a workspace root', async () => {
  for (const text of ['root: ~/src\n', '{}\n']) {
    const dir = repo({ 'layers/base/workspaces.yaml': text });
    const refused = compose(dir, host);
    await expect(refused, text).rejects.toThrow('layers/base/workspaces.yaml');
    await expect(refused, text).rejects.toThrow(/remove it/);
  }
});

test.each([
  '"~/": {state: absent}',
  '"/opt/file": {state: absent}',
  '"~/a/../b": {state: absent}',
  '"~/a": {link: "relative"}',
  '"~/a": {link: "~/b/../c"}',
  '"~/a": {mode: "600"}',
  '"~/a": {mode: "0600", state: absent}',
  '"~/no-source": {mode: "0644"}',
  '"~/a": {state: absent}\n"~//a": {link: "/opt/a"}',
  '"~/a": {link: "~/b"}',
  '"~/a": {state: absent}',
  '"__proto__": {state: absent}',
])('refuses an invalid or conflicting files.yaml entry %s', async (text) => {
  const dir = repo({ 'layers/base/files/a': 'content', 'layers/base/files.yaml': text });
  await expect(compose(dir, host)).rejects.toThrow('layers/base/files.yaml');
});

test('a declared file must stay readable by its owner for verification and drift', async () => {
  const withMode = (mode: string) =>
    compose(
      repo({
        'layers/base/files/a': 'content',
        'layers/base/files.yaml': `"~/a": { mode: "${mode}" }`,
      }),
      host,
    );
  await expect(withMode('0377')).rejects.toThrow(/~\/a.*owner.*read.*verify.*drift/i);
  await expect(withMode('0000')).rejects.toThrow(/owner.*read/);
  await expect(withMode('0400')).resolves.toBeDefined();
  await expect(withMode('0777')).resolves.toBeDefined();
});

test.each([
  ['a copied file', 'layers/base/files/config/item', 'text'],
  ['a rendered file', 'layers/host-box/files/config/item.json.yaml', 'name: example'],
  ['a removal', 'layers/host-box/files.yaml', '"~/config/item": {state: absent}'],
  ['a link', 'layers/host-box/files.yaml', '"~/config/item": {link: "/opt/tool"}'],
])(
  'rejects %s beneath a declared link before a run can touch the old target',
  async (_, source, value) => {
    const dir = repo({
      'layers/base/files.yaml': '"~/config": {link: "~/active-profile"}',
      [source]: value,
    });
    await expect(compose(dir, host)).rejects.toThrow(
      /~\/config\/item.*~\/config.*~\/active-profile\/item/,
    );
  },
);

test('checks link ancestors on path boundaries after all scopes have composed', async () => {
  const dir = repo({
    'layers/base/files.yaml': '"~/config": {link: "~/base"}',
    'layers/host-box/files.yaml': '"~/config": {link: "~/current"}',
    'layers/base/files/config-old/item': 'allowed',
    'layers/base/files/current/item': 'direct',
  });
  await expect(compose(dir, host)).resolves.toBeDefined();
});
