import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { Host } from '../fleet/schema.js';
import { compose, layerNames } from './compose.js';
import { composeValue } from './values.js';

function mergeValue(base: unknown, over: unknown) {
  const parts = base === undefined ? [] : [{ scope: 'base', value: base }];
  return composeValue([...parts, { scope: 'host-box', value: over }], ['settings'], []);
}

const host: Host = {
  name: 'box',
  os: 'debian',
  access: 'admin',
  lifecycle: 'long-lived',
  tags: ['server'],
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

test('a Node composes each tag once in lexical order after its OS and before itself', () => {
  expect(layerNames({ ...host, tags: ['server', 'dev', 'server'] })).toEqual([
    'base',
    'os-debian',
    'tag-dev',
    'tag-server',
    'host-box',
  ]);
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

test('unnamed maps that differ only in key order are one entry', () => {
  expect(
    mergeValue(
      [{ source: 'shared', target: 'local' }],
      [
        { target: 'local', source: 'shared' },
        { target: 'local', source: 'other' },
      ],
    ),
  ).toEqual([
    { source: 'shared', target: 'local' },
    { source: 'other', target: 'local' },
  ]);
  expect(
    mergeValue(
      [{ match: { host: 'a', port: 1 } }],
      [{ match: { port: 1, host: 'a' } }, { match: { port: 2, host: 'a' } }],
    ),
  ).toEqual([{ match: { host: 'a', port: 1 } }, { match: { host: 'a', port: 2 } }]);
  expect(
    mergeValue(undefined, [
      { a: 1, b: 2 },
      { b: 2, a: 1 },
    ]),
  ).toEqual([{ a: 1, b: 2 }]);
});

test('a list keeps nan, each infinity and null as separate entries, as TOML can spell each one', () => {
  expect(
    mergeValue(
      [Number.NaN, Number.POSITIVE_INFINITY, null],
      [Number.NEGATIVE_INFINITY, Number.NaN, 1],
    ),
  ).toEqual([Number.NaN, Number.POSITIVE_INFINITY, null, Number.NEGATIVE_INFINITY, 1]);
});

test('tags that write one unnamed map in a different key order agree on one entry', async () => {
  const dir = repo({
    'layers/tag-a/files/tool.json.yaml': 'rules: [{source: shared, target: local}]',
    'layers/tag-b/files/tool.json.yaml': 'rules: [{target: local, source: shared}]',
  });
  const composed = await compose(dir, { ...host, tags: ['a', 'b'] });
  expect(composed.data['files/tool.json']).toEqual({
    rules: [{ source: 'shared', target: 'local' }],
  });
  expect(composed.origins).toContainEqual({
    path: ['files/tool.json', 'rules', 0],
    scopes: ['tag-a', 'tag-b'],
  });
});

test('compose merges YAML across layers and lets a later file replace an earlier one', async () => {
  const dir = repo({
    'layers/base/files/.config/tool/settings.json.yaml': 'theme: dark\nmode: fast\n',
    'layers/host-box/files/.config/tool/settings.json.yaml': 'mode: slow\n',
    'layers/base/files/.config/tool/init.sh': 'base',
    'layers/tag-server/files/.config/tool/init.sh': 'server',
  });
  const composed = await compose(dir, host);
  expect(composed.data['files/.config/tool/settings.json']).toEqual({
    theme: 'dark',
    mode: 'slow',
  });
  expect(composed.files.get('files/.config/tool/init.sh')?.layer).toBe('tag-server');
  expect(composed.layers.filter((l) => l.present).map((l) => l.name)).toEqual([
    'base',
    'tag-server',
    'host-box',
  ]);
});

test('rendered data keeps each key as its file writes it, and scopes merge on that spelling', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/tool.json.yaml': "01: base\n'1': base\n1.0: base\n",
      'layers/host-box/files/tool.json.yaml': '01: box\n',
    }),
    host,
  );
  expect(composed.data['files/tool.json']).toEqual({ '01': 'box', '1': 'base', '1.0': 'base' });
});

test.each([
  ['layers/base/scripts.yaml', '!!omap\n- a: {check: test -e a, apply: touch a}\n', '!!omap'],
  ['layers/base/variables.yaml', 'release: !!timestamp 2026-01-31\n', '!!timestamp'],
  ['layers/base/files/tool.json.yaml', 'names: !!set {a, b}\n', '!!set'],
  ['layers/base/files/tool.toml.yaml', 'keep: 1\nlost: !!merge x\n', '!!merge'],
  ['layers/base/files/tool.json.yaml', '%YAML 1.1\n---\nrelease: 2026-01-31\n', '%YAML 1.1'],
])(
  'a value the layers would lose in %s is refused, naming the file',
  async (path, text, problem) => {
    const composed = compose(repo({ [path]: text }), host);
    await expect(composed).rejects.toThrow(path);
    await expect(composed).rejects.toThrow(problem);
  },
);

test.each([
  ['layers/base/variables.yaml', '1.0: text', '"1.0"'],
  [
    'layers/base/recipes.yaml',
    'recipes: {one: {steps: {run: {check: a, apply: b}}}}\nuse: {1.0: {recipe: one}}',
    '"1.0"',
  ],
  ['layers/base/scripts.yaml', "1: {check: a, apply: b}\n'1': {check: c, apply: d}", 'unique'],
])('a refused name in %s names the file', async (path, text, problem) => {
  const refused = compose(repo({ [path]: text }), host);
  await expect(refused).rejects.toThrow(path);
  await expect(refused).rejects.toThrow(problem);
});

test.each([
  ['layers', 'elsewhere'],
  ['layers/base', 'elsewhere/base'],
  ['layers/base/files', 'elsewhere/base/files'],
  ['layers/base/files/sub', 'elsewhere/base/files'],
  ['layers/base/files/item', 'elsewhere/base/files/item'],
  ['layers/base/files.yaml', 'elsewhere/base/files.yaml'],
  ['layers/tag-server/grants.yaml', 'elsewhere/base/files.yaml'],
  ['layers/tag-server/variables.yaml', 'elsewhere/base/files.yaml'],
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
  for (const path of ['mise.yaml', 'shell/zshrc/50-mise.zsh', 'agents/x.md']) {
    const dir = repo({ [`layers/tag-server/${path}`]: 'x: 1\n' });
    await expect(compose(dir, host), path).rejects.toThrow(`layers/tag-server/${path}`);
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

test('only the Node can settle a tag conflict at the exact variable, retaining sibling values and their scopes', async () => {
  const dir = repo({
    'layers/base/variables.yaml': 'editor: {theme: light, tabs: 2}',
    'layers/os-debian/variables.yaml': 'editor: {tabs: 4}',
    'layers/tag-server/variables.yaml': 'editor: {theme: dark, wrap: true}',
    'layers/tag-dev/variables.yaml': 'editor: {theme: light, wrap: true}',
    'layers/host-box/variables.yaml': 'editor: {tabs: 8}',
  });
  const node = { ...host, tags: ['server', 'dev'] };
  await expect(compose(dir, node)).rejects.toThrow(
    /variables.*editor.theme.*tag-dev.*tag-server.*Node/,
  );
  writeFileSync(join(dir, 'layers/host-box/variables.yaml'), 'editor: {theme: auto}');
  const composed = await compose(dir, node);
  expect(Object.fromEntries(composed.variables)).toEqual({
    'editor.theme': 'auto',
    'editor.tabs': 4,
    'editor.wrap': true,
  });
  expect(composed.origins).toEqual(
    expect.arrayContaining([
      { path: ['variables', 'editor', 'theme'], scopes: ['host-box'] },
      { path: ['variables', 'editor', 'tabs'], scopes: ['os-debian'] },
      { path: ['variables', 'editor', 'wrap'], scopes: ['tag-dev', 'tag-server'] },
    ]),
  );
  const reversed = await compose(dir, { ...node, tags: ['dev', 'server', 'dev'] });
  expect(reversed.variables).toEqual(composed.variables);
  expect(reversed.origins).toEqual(composed.origins);
});

test.each(['a.b: 1', 'a: {"": 1}', 'a: null', 'a: .inf', 'a: []', '[bad]', 'null'])(
  'refuses invalid variables %s even when overridden',
  async (text) => {
    const dir = repo({
      'layers/base/variables.yaml': text,
      'layers/host-box/variables.yaml': 'a: 1',
    });
    await expect(compose(dir, host)).rejects.toThrow('layers/base/variables.yaml');
  },
);

test('rendered maps and named list entries merge across tags without a last tag winning', async () => {
  const dir = repo({
    'layers/base/files/tool.json.yaml':
      'plugins: ["!!glob",old]\nprofiles: [{name: "!work", indent: 2}]',
    'layers/tag-server/files/tool.json.yaml':
      'plugins: [server, "!old"]\nprofiles: [{name: "!work", theme: light, wrap: true}]',
    'layers/tag-dev/files/tool.json.yaml':
      'plugins: [dev, "!!glob"]\nprofiles: [{name: "!work", theme: dark}]',
    'layers/host-box/files/tool.json.yaml': 'profiles: [{name: "!work", font: mono}]',
  });
  const node = { ...host, tags: ['server', 'dev'] };
  await expect(compose(dir, node)).rejects.toThrow(
    /tool.json.*profiles.*theme.*tag-dev.*tag-server/,
  );
  writeFileSync(
    join(dir, 'layers/host-box/files/tool.json.yaml'),
    'profiles: [{name: "!work", theme: auto}]',
  );
  const composed = await compose(dir, node);
  expect(composed.data['files/tool.json']).toEqual({
    plugins: ['!glob', 'dev', 'server'],
    profiles: [{ name: '!work', indent: 2, theme: 'auto', wrap: true }],
  });
  expect(composed.origins).toContainEqual({
    path: ['files/tool.json', 'profiles', 0, 'wrap'],
    scopes: ['tag-server'],
  });
  expect(composed.origins).toContainEqual({
    path: ['files/tool.json', 'plugins', 1],
    scopes: ['tag-dev'],
  });
});

test('opposite list directions conflict until the Node settles that item', async () => {
  const dir = repo({
    'layers/tag-a/files/tool.json.yaml': 'items: ["!!x"]',
    'layers/tag-b/files/tool.json.yaml': 'items: ["!!!x"]',
    'layers/host-box/files/tool.json.yaml': 'items: [y]',
  });
  const node = { ...host, tags: ['a', 'b'] };
  await expect(compose(dir, node)).rejects.toThrow(/items.*!x.*tag-a.*tag-b/);
  writeFileSync(join(dir, 'layers/host-box/files/tool.json.yaml'), 'items: ["!!x"]');
  expect((await compose(dir, node)).data['files/tool.json']).toEqual({ items: ['!x'] });
});

test('a missing reference names the declaration and missing variable', async () => {
  const dir = repo({
    'layers/base/files/tool.json.yaml': 'editor: {enabled: true}',
    'layers/tag-server/files/tool.json.yaml': `editor: {theme: "\${editor.theme}"}`,
  });
  await expect(compose(dir, host)).rejects.toThrow(
    /layers\/tag-server\/files\/tool.json.yaml.*editor.theme/,
  );
});

test.each(['json', 'toml'])(
  'unions and removes substituted list values once in %s',
  async (format) => {
    const file = `files/tool.${format}`;
    const dir = repo({
      'layers/base/variables.yaml': `version: "2.1"\npattern: "!x"\nnumber: 2\nraw: "\${literal}"`,
      [`layers/base/${file}.yaml`]: [
        `keep: ["\${version}"]`,
        `remove: ["\${version}", "3"]`,
        `patterns: ["\${pattern}", "!!\${version}", "\${raw}"]`,
        `numbers: ["\${number}", 2]`,
        `profiles: [{name: "\${literal}", versions: ["\${version}"]}]`,
      ].join('\n'),
      [`layers/tag-server/${file}.yaml`]: [
        'keep: ["2.1"]',
        'remove: ["!2.1"]',
        `profiles: [{name: "\${literal}", versions: ["2.1"]}]`,
      ].join('\n'),
    });
    expect((await compose(dir, host)).data[file]).toEqual({
      keep: ['2.1'],
      remove: ['3'],
      patterns: ['!x', '!2.1', `\${literal}`],
      numbers: [2],
      profiles: [{ name: `\${literal}`, versions: ['2.1'] }],
    });
  },
);

test('comment-only variables and grants contribute no values or grant directions', async () => {
  const dir = repo({
    'layers/base/variables.yaml': 'theme: dark',
    'layers/base/grants.yaml': '[apply]',
    'layers/tag-server/variables.yaml': '# none yet\n',
    'layers/tag-server/grants.yaml': '# none yet\n',
  });
  const composed = await compose(dir, host);
  expect(composed.grants).toEqual(['apply']);
  expect(Object.fromEntries(composed.variables)).toEqual({ theme: 'dark' });
});

test('grant directions identify the winning scope even for a removal, and tag conflicts need a Node choice', async () => {
  const dir = repo({
    'layers/base/grants.yaml': '[apply]',
    'layers/os-debian/grants.yaml': '["!apply"]',
    'layers/tag-a/grants.yaml': '[apply]',
    'layers/tag-b/grants.yaml': '["!apply"]',
  });
  const os = await compose(dir, host);
  expect(os.grants).toEqual([]);
  expect(os.origins).toContainEqual({ path: ['grants', 'apply'], scopes: ['os-debian'] });
  for (const tags of [
    ['a', 'b'],
    ['b', 'a'],
  ]) {
    await expect(compose(dir, { ...host, tags })).rejects.toThrow(
      /grants.*apply.*tag-a.*tag-b.*Node/,
    );
    const node = await compose(dir, { ...host, tags, grants: ['apply'] });
    expect(node.grants).toEqual(['apply']);
    expect(node.origins).toContainEqual({ path: ['grants', 'apply'], scopes: ['host-box'] });
  }
});

test('a Node declaration and its scope grant cannot contradict each other', async () => {
  const dir = repo({ 'layers/host-box/grants.yaml': '["!apply"]' });
  await expect(compose(dir, { ...host, grants: ['apply'] })).rejects.toThrow(/host-box.*apply/);
});

test.each(['[apply, "!apply"]', '[other]', `["\${grant}"]`, '{}', 'null'])(
  'refuses invalid grant declarations %s even when overridden',
  async (text) => {
    const dir = repo({ 'layers/base/grants.yaml': text });
    await expect(compose(dir, { ...host, grants: ['apply'] })).rejects.toThrow(
      /layers\/base\/grants.yaml.*apply/,
    );
  },
);

test.each([
  ['mode', `"\${bad}"`, 'bad: "0377"', 'owner'],
  ['mode', `"\${bad}"`, 'bad: 600', 'octal'],
  ['link', `"\${bad}"`, 'bad: "~/../x"', '..'],
  ['link', `"\${bad}"`, 'bad: true', 'path'],
])('validates %s after substitution of %s from %s', async (field, value, variables, reason) => {
  const dir = repo({
    'layers/base/files.yaml': `"~/item": {${field}: ${value}}`,
    'layers/base/variables.yaml': variables,
    ...(field === 'mode' ? { 'layers/base/files/item': 'text' } : {}),
  });
  await expect(compose(dir, host)).rejects.toThrow(reason);
});

test('a template needs plain content, and cannot accompany a link or absence', async () => {
  for (const value of [
    '{template: true}',
    '{template: false, link: "~/a"}',
    '{template: true, state: absent}',
  ]) {
    await expect(
      compose(repo({ 'layers/base/files.yaml': `"~/item": ${value}` }), host),
    ).rejects.toThrow('files.yaml');
  }
  await expect(
    compose(
      repo({
        'layers/base/files.yaml': '"~/item.json": {template: true}',
        'layers/base/files/item.json.yaml': 'a: 1',
      }),
      host,
    ),
  ).rejects.toThrow(/template.*plain/);
});

test('a Node mode settles only a mode conflict and different plain files still conflict', async () => {
  const dir = repo({
    'layers/tag-a/files/tool': 'one',
    'layers/tag-b/files/tool': 'two',
    'layers/tag-a/files.yaml': '"~/tool": {mode: "0644"}',
    'layers/tag-b/files.yaml': '"~/tool": {mode: "0600"}',
    'layers/host-box/files.yaml': '"~/tool": {mode: "0640"}',
  });
  const node = { ...host, tags: ['b', 'a'] };
  await expect(compose(dir, node)).rejects.toThrow(/tool.*content.*tag-a.*tag-b/);
  writeFileSync(join(dir, 'layers/tag-b/files/tool'), 'one');
  const result = await compose(dir, node);
  expect(result.origins).toContainEqual({
    path: ['~/tool', 'content'],
    scopes: ['tag-a', 'tag-b'],
  });
  expect(result.entries.get('~/tool')).toMatchObject({ mode: 0o640 });
  writeFileSync(join(dir, 'layers/host-box/files.yaml'), '{}');
  await expect(compose(dir, node)).rejects.toThrow(/tool.*mode.*tag-a.*tag-b/);
  mkdirSync(join(dir, 'layers/host-box/files'));
  writeFileSync(join(dir, 'layers/host-box/files/tool'), 'node');
  await expect(compose(dir, node)).rejects.toThrow(/tool.*mode.*tag-a.*tag-b/);
});

test.each([
  ['{link: "~/a"}', '{link: "~/b"}'],
  ['{link: "~/a"}', '{state: absent}'],
  ['{template: false}', '{template: true}'],
  ['{mode: "0600"}', '{state: absent}'],
])('two tags disagreeing on %s and %s need an explicit Node choice', async (left, right) => {
  const dir = repo({
    'layers/base/files/tool': 'one',
    'layers/tag-a/files.yaml': `"~/tool": ${left}`,
    'layers/tag-b/files.yaml': `"~/tool": ${right}`,
    'layers/host-box/files.yaml': '{}',
  });
  const node = { ...host, tags: ['b', 'a'] };
  await expect(compose(dir, node)).rejects.toThrow(/tool.*tag-a.*tag-b/);
  writeFileSync(join(dir, 'layers/host-box/files.yaml'), '"~/tool": {link: "~/node"}');
  expect((await compose(dir, node)).entries.get('~/tool')).toEqual({ link: '~/node' });
});

test.each(['{link: "~/target"}', '{state: absent}'])(
  'a tag %s clears inherited content, permissions and template choice',
  async (declaration) => {
    const dir = repo({
      'layers/base/files/item': 'base',
      'layers/base/files.yaml': '"~/item": {template: true, mode: "0600"}',
      'layers/tag-server/files.yaml': `"~/item": ${declaration}`,
      'layers/host-box/files/item': 'node',
    });
    expect((await compose(dir, host)).entries.has('~/item')).toBe(false);
    const noContent = repo({
      'layers/base/files/item': 'base',
      'layers/tag-server/files.yaml': `"~/item": ${declaration}`,
      'layers/host-box/files.yaml': '"~/item": {mode: "0640"}',
    });
    await expect(compose(noContent, host)).rejects.toThrow(/no file content/);
  },
);

test('a scalar tag replacement discards the broader map before a new Node map', async () => {
  const dir = repo({
    'layers/base/variables.yaml': 'editor: {theme: dark}',
    'layers/tag-server/variables.yaml': 'editor: true',
    'layers/host-box/variables.yaml': 'editor: {wrap: true}',
  });
  expect(Object.fromEntries((await compose(dir, host)).variables)).toEqual({ 'editor.wrap': true });
});

test('a string removal applies to the whole incoming list and later scopes may add it back', async () => {
  const dir = repo({
    'layers/base/files/tool.json.yaml': 'items: ["!!!x", "!!x", "!!y"]',
  });
  expect((await compose(dir, host)).data['files/tool.json']).toEqual({ items: ['!y'] });
  mkdirSync(join(dir, 'layers/tag-server/files'), { recursive: true });
  writeFileSync(join(dir, 'layers/tag-server/files/tool.json.yaml'), 'items: ["!!x"]');
  expect((await compose(dir, host)).data['files/tool.json']).toEqual({ items: ['!y', '!x'] });
});

test('empty merged collections retain their origins, including the scope removing the last item', async () => {
  const dir = repo({
    'layers/base/files/tool.json.yaml': 'items: [last]\nsettings: {}',
    'layers/tag-server/files/tool.json.yaml': 'items: ["!last"]',
  });
  const result = await compose(dir, host);
  expect(result.data['files/tool.json']).toEqual({ items: [], settings: {} });
  expect(result.origins).toContainEqual({
    path: ['files/tool.json', 'items'],
    scopes: ['tag-server'],
  });
  expect(result.origins).toContainEqual({
    path: ['files/tool.json', 'settings'],
    scopes: ['base'],
  });
});

test('a copy and rendered data from different tags identify both scopes', async () => {
  const dir = repo({
    'layers/tag-a/files/tool.json': '{}',
    'layers/tag-b/files/tool.json.yaml': 'settings: {}',
  });
  await expect(compose(dir, { ...host, tags: ['a', 'b'] })).rejects.toThrow(
    /tool.json.*tag-a.*tag-b/,
  );
});

test.each([
  ['a', 'b'],
  ['b', 'a'],
])(
  'a Node keeping a named entry settles tag %s adding and tag %s removing it',
  async (add, remove) => {
    const dir = repo({
      'layers/base/files/tool.json.yaml': 'profiles: [{name: work, color: blue, size: 1}]',
      [`layers/tag-${add}/files/tool.json.yaml`]: 'profiles: [{name: work, count: 2}]',
      [`layers/tag-${remove}/files/tool.json.yaml`]: 'profiles: ["!work"]',
      'layers/host-box/files/tool.json.yaml': 'profiles: [{name: work, enabled: true}]',
    });
    const result = await compose(dir, { ...host, tags: ['a', 'b'] });
    expect(result.data['files/tool.json']).toEqual({
      profiles: [{ name: 'work', color: 'blue', size: 1, count: 2, enabled: true }],
    });
    writeFileSync(join(dir, 'layers/host-box/files/tool.json.yaml'), 'profiles: ["!work"]');
    const removed = await compose(dir, { ...host, tags: ['a', 'b'] });
    expect(removed.data['files/tool.json']).toEqual({ profiles: [] });
  },
);

test('a Node adding an entry after an unopposed tag removal starts fresh', async () => {
  const dir = repo({
    'layers/base/files/tool.json.yaml': 'profiles: [{name: work, color: blue}]',
    'layers/tag-server/files/tool.json.yaml': 'profiles: ["!work"]',
    'layers/host-box/files/tool.json.yaml': 'profiles: [{name: work, enabled: true}]',
  });
  expect((await compose(dir, host)).data['files/tool.json']).toEqual({
    profiles: [{ name: 'work', enabled: true }],
  });
});

test('a Node settles peer package policies by replacing the declaration, leaving other kinds alone', async () => {
  const checkout = repo({
    'layers/base/packages.yaml':
      'inventory: false\nitems: [{manager: brew, name: tool, options: {kind: cask, greedy: true}}]',
    'layers/tag-dev/packages.yaml': 'items: [{manager: brew, name: tool, version: latest}]',
    'layers/tag-server/packages.yaml': 'items: [{manager: brew, name: tool, state: absent}]',
  });
  const mac = { ...host, os: 'darwin' as const, tags: ['dev', 'server'] };
  await expect(compose(checkout, mac)).rejects.toThrow(/conflicting declarations/);
  mkdirSync(join(checkout, 'layers/host-box'));
  writeFileSync(
    join(checkout, 'layers/host-box/packages.yaml'),
    'items: [{manager: brew, name: tool}]',
  );
  const { packages } = await compose(checkout, mac);
  expect(packages?.inventory).toBe(false);
  expect(packages?.items).toEqual([
    { manager: 'brew', name: 'tool', kind: 'cask', greedy: true, state: 'present' },
    { manager: 'brew', name: 'tool', kind: 'formula', greedy: false, state: 'present' },
  ]);
});

test.each([
  'items: [{manager: brew, name: hello, version: "^2"}]',
  'items: [{manager: brew, name: hello, options: {greedy: true}}]',
  'items: [{manager: brew, name: example/tools, version: latest, options: {kind: tap}}]',
  'items: [{manager: brew, name: hello, state: absent, version: latest}]',
  'items: [{manager: brew, name: -q}]',
  'items: [{manager: brew, name: hello}, {manager: brew, name: homebrew/core/hello, state: absent}]',
  'items: [{manager: brew, name: tool, options: {kind: cask}}, {manager: brew, name: TOOL, options: {kind: cask}}]',
])('rejects unsupported or ambiguous Homebrew configuration at read time: %s', async (text) => {
  await expect(
    compose(repo({ 'layers/base/packages.yaml': text }), { ...host, os: 'darwin' }),
  ).rejects.toThrow('layers/base/packages.yaml');
});

test('a fleet script cannot replace a package setup step by reusing its identity', async () => {
  const dir = repo({
    'layers/base/packages.yaml': 'items: [{manager: brew, name: hello}]',
    'layers/base/scripts.yaml': 'packages.homebrew: {check: "true", apply: "true"}',
  });
  await expect(compose(dir, { ...host, os: 'darwin' })).rejects.toThrow('packages.homebrew');
});

test('a fleet script cannot take the mise setup step’s identity', async () => {
  const dir = repo({
    'layers/base/packages.yaml': 'items: [{manager: mise, name: node}]',
    'layers/base/scripts.yaml': 'packages.mise: {check: "true", apply: "true"}',
  });
  await expect(compose(dir, host)).rejects.toThrow('packages.mise');
});
