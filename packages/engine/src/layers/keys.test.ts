import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { compose } from './compose.js';

function configuration(documents: Record<string, string>) {
  const root = makeScratchDirectory('keys');
  for (const [path, text] of Object.entries(documents)) {
    const file = join(root, 'layers', path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text);
  }
  return compose(root, {
    name: 'node-a',
    tags: ['editor', 'dev'],
    os: 'debian',
    grants: [],
    access: 'admin',
    lifecycle: 'long-lived',
  });
}

const plugins =
  'extra-plugins: {path: ~/settings, format: json, key: [plugins], hold: contain, value: [format]}';

test('key lists use substituted identities for union and removal without interpreting output as syntax', async () => {
  const result = await configuration({
    'base/variables.yaml': 'plugin: format\nobsolete: legacy\npattern: "!literal"',
    'base/keys.yaml': `extra-plugins: {path: ~/settings, format: json, key: [plugins], hold: contain, value: ["\${plugin}", "\${obsolete}", "\${pattern}"]}`,
    'tag-dev/keys.yaml': 'extra-plugins: {value: [format, "!legacy", lint]}',
  });
  expect(result.keys?.get('extra-plugins')?.value).toEqual(['format', '!literal', 'lint']);
});

test('keys inherit fields separately, merge maps and union lists with one substitution pass', async () => {
  const result = await configuration({
    'base/keys.yaml': `${
      plugins
    }\nui: {path: ~/settings, format: json, key: [display, theme], hold: enforce, value: {theme: {color: "\${color}", size: 1}, modes: [x, y]}}`,
    'base/variables.yaml': 'color: true',
    'tag-dev/keys.yaml':
      'extra-plugins: {value: [lint]}\nui: {key: [ui.theme], value: {theme: {size: 2}, modes: ["!x"]}}',
    'tag-editor/keys.yaml': 'ui: {hold: default}',
  });
  expect(result.keys?.get('extra-plugins')?.value).toEqual(['format', 'lint']);
  expect(result.keys?.get('ui')).toEqual({
    path: '~/settings',
    format: 'json',
    key: ['ui.theme'],
    hold: 'default',
    value: { theme: { color: true, size: 2 }, modes: ['y'] },
  });
  expect(result.origins).toContainEqual({ path: ['keys', 'ui', 'key'], scopes: ['tag-dev'] });
});

test('tag conflicts name the field and scopes until the Node chooses the whole key path', async () => {
  const layers = {
    'base/keys.yaml': plugins,
    'tag-dev/keys.yaml': 'extra-plugins: {key: [x]}',
    'tag-editor/keys.yaml': 'extra-plugins: {key: [y]}',
  };
  await expect(configuration(layers)).rejects.toThrow(/extra-plugins.key.*tag-dev.*tag-editor/);
  const result = await configuration({
    ...layers,
    'host-node-a/keys.yaml': 'extra-plugins: {key: [z]}',
  });
  expect(result.keys?.get('extra-plugins')?.key).toEqual(['z']);
});

test.each([
  [
    'keys.yaml',
    'other: {path: ~/./settings, format: json, key: [plugins], hold: default, value: x}',
  ],
  [
    'keys.yaml',
    'other: {path: ~/settings, format: json, key: [plugins, x], hold: default, value: x}',
  ],
  ['keys.yaml', 'other: {path: ~/settings, format: yaml, key: [x], hold: default, value: x}'],
  ['files.yaml', '~/settings: {link: ~/elsewhere}'],
  ['files.yaml', '~/settings: {state: absent}'],
  ['files/settings', 'text'],
])('rejects overlap with %s containing %s after composition', async (document, text) => {
  await expect(
    configuration({ 'base/keys.yaml': plugins, [`tag-dev/${document}`]: text }),
  ).rejects.toThrow(/settings.*extra-plugins|extra-plugins.*settings/);
});

test('refuses a shared settings destination beneath a declared link', async () => {
  await expect(
    configuration({
      'base/keys.yaml': plugins.replace('~/settings', '~/dir/settings'),
      'base/files.yaml': '~/dir: {link: ~/other}',
    }),
  ).rejects.toThrow(/link/);
});

test('a map entry cannot disappear silently when validation cannot carry it', async () => {
  await expect(
    configuration({ 'base/keys.yaml': plugins.replace('[format]', '{__proto__: true}') }),
  ).rejects.toThrow(/value/);
});
