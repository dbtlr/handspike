import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { readRollouts } from './rollouts.js';

// What the entries of a rollout stage list on each Node, and the rules that keep the lists honest:
// docs/procedures.md, "Roll out declarations in a stage".

function checkout(files: Readonly<Record<string, string>>) {
  const repo = makeScratchDirectory('rollout-fleet');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return repo;
}

const nodes = {
  'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [client]\n',
  'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client]\n',
  'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\n',
};

const recipes = `recipes:
  source:
    inputs: [path]
    steps:
      clone: {inputs: {DIR: "\${path}"}, outputs: [head], check: test -d "$DIR", apply: clone}
    expose:
      path: {value: "\${path}", requires: [clone]}
  hooks:
    inputs: [directory]
    steps:
      install: {inputs: {DIR: "\${directory}"}, check: test -d "$DIR", apply: hooks}
    files:
      "~/.hooks": {content: hooks}
  service:
    inputs: [path]
    use:
      source: {recipe: source, with: {path: "\${path}"}}
    packages:
      tool: {manager: apt, name: jq, version: latest}
    files:
      "~/bin/service": {content: "service"}
    keys:
      port: {path: "~/.service.json", format: json, key: [port], hold: enforce, value: 80}
    jobs:
      service-report: {command: /usr/bin/true, log: "~/service.log", schedule: {everyMinutes: 15}}
    expose:
      path: source.path
`;
const use = `use:
  service:
    recipe: service
    with: {path: "\${root}/service"}
    compose:
      extra: {recipe: hooks, with: {directory: {ref: path}}}
  services: {recipe: source, with: {path: /srv/other}}
`;
const service = {
  ...nodes,
  'layers/base/recipes.yaml': recipes,
  'layers/tag-client/recipes.yaml': use,
  'layers/base/variables.yaml': 'root: /srv\n',
};

const procedure = (rollout: string, on = '{tag: client}', name = 'clients') =>
  `  - {name: ${name}, on: ${on}, rollout: [${rollout}]}\n`;
const update = (...stages: readonly string[]) => ({
  'fleet/procedures/update.yaml': `stages:\n${stages.join('')}`,
});

async function listed(files: Readonly<Record<string, string>>, node = 'node-a') {
  const [stage] = await readRollouts(checkout(files));
  return Object.fromEntries(stage?.nodes.get(node)?.listed ?? []);
}

test('a use lists everything it places, with the uses and additions inside it, and nothing beside it', async () => {
  const entries = ['use service'];
  expect(await listed({ ...service, ...update(procedure('{use: service}')) })).toEqual({
    'files.file:~/.hooks': entries,
    'files.file:~/bin/service': entries,
    'jobs.schedule:service-report': entries,
    'packages.item:apt:jq': entries,
    'scripts.step:service.extra.install': entries,
    'scripts.step:service.source.clone': entries,
    'settings.key:["~/.service.json",["port"]]': entries,
  });
});

test('a dotted name lists one use inside another, or one addition', async () => {
  const both = update(procedure('{use: service.source}, {use: service.extra}'));
  expect(await listed({ ...service, ...both })).toEqual({
    'files.file:~/.hooks': ['use service.extra'],
    'scripts.step:service.extra.install': ['use service.extra'],
    'scripts.step:service.source.clone': ['use service.source'],
  });
});

test('a single entry lists one declaration, from a recipe or from a scope’s own file', async () => {
  const entries = [
    '{step: service.source.clone}',
    '{step: own}',
    '{package: "apt:jq"}',
    '{package: "mise:node"}',
    '{file: "~/bin/service"}',
    '{file: "~/link"}',
    '{file: "~/gone"}',
    '{file: "~/.config/tool.toml"}',
    '{key: service.port}',
    '{key: editor}',
    '{job: service-report}',
    '{job: own-job}',
  ];
  const own = {
    'layers/base/files.yaml': '"~/link": {link: ~/bin/service}\n"~/gone": {state: absent}\n',
    'layers/base/files/.config/tool.toml.yaml': 'a: 1\n',
    'layers/base/jobs.yaml':
      'own-job: {command: /usr/bin/true, log: ~/own.log, schedule: {everyMinutes: 30}}\n',
    'layers/base/keys.yaml':
      'editor: {path: ~/.editor.json, format: json, key: [theme], hold: default, value: dark}\n',
    'layers/base/packages.yaml': 'items: [{manager: mise, name: node, version: "24"}]\n',
    'layers/base/scripts.yaml': 'own: {check: "true", apply: "true"}\n',
  };
  const found = await listed({ ...service, ...own, ...update(procedure(entries.join(', '))) });
  expect(found).toEqual({
    'files.file:~/.config/tool.toml': ['file ~/.config/tool.toml'],
    'files.file:~/bin/service': ['file ~/bin/service'],
    'files.file:~/gone': ['file ~/gone'],
    'files.file:~/link': ['file ~/link'],
    'jobs.schedule:own-job': ['job own-job'],
    'jobs.schedule:service-report': ['job service-report'],
    'packages.item:apt:jq': ['package apt:jq'],
    'packages.item:mise:node': ['package mise:node'],
    'scripts.step:own': ['step own'],
    'scripts.step:service.source.clone': ['step service.source.clone'],
    'settings.key:["~/.editor.json",["theme"]]': ['key editor'],
    'settings.key:["~/.service.json",["port"]]': ['key service.port'],
  });
});

test('one stage can list a declaration through a use and singly', async () => {
  const twice = update(procedure('{use: service}, {package: "apt:jq"}'));
  expect((await listed({ ...service, ...twice }))['packages.item:apt:jq']).toEqual([
    'use service',
    'package apt:jq',
  ]);
});

test('each Node has the text it composes, and a Node outside the stage is not in it', async () => {
  const [stage] = await readRollouts(
    checkout({
      ...service,
      'layers/host-node-b/variables.yaml': 'root: /data\n',
      ...update(procedure('{step: service.source.clone}')),
    }),
  );
  const text = (node: string) =>
    stage?.nodes.get(node)?.declared.get('scripts.step:service.source.clone')?.value;
  expect(text('node-a')).toMatchObject({ inputs: { DIR: '/srv/service' } });
  expect(text('node-b')).toMatchObject({ inputs: { DIR: '/data/service' } });
  expect([...stage!.nodes.keys()]).toEqual(['node-a', 'node-b']);
  expect(stage).toMatchObject({ procedure: 'update', stage: 'clients' });
});

test('an entry needs one Node of its stage that declares it, and that can be as absent', async () => {
  const files = {
    ...nodes,
    'layers/host-node-b/packages.yaml': 'items: [{manager: apt, name: jq, state: absent}]\n',
    ...update(procedure('{package: "apt:jq"}')),
  };
  expect(await listed(files, 'node-a')).toEqual({});
  expect(await listed(files, 'node-b')).toEqual({ 'packages.item:apt:jq': ['package apt:jq'] });
});

test('a fleet without rollout stages has nothing listed', async () => {
  expect(await readRollouts(checkout(nodes))).toEqual([]);
  const steps = 'stages: [{name: a, on: {node: gone}, steps: [{name: s, apply: x}]}]';
  expect(await readRollouts(checkout({ ...nodes, 'fleet/procedures/run.yaml': steps }))).toEqual(
    [],
  );
});

const auto = 'items: [{manager: apt, name: jq, version: latest, autoUpdate: true}]\n';
test.each([
  [
    'a use no Node of the stage has',
    update(procedure('{use: servcie}')),
    /stage clients, rollout entry use servcie: /u,
  ],
  [
    'a declaration only a Node outside the stage has',
    {
      ...update(procedure('{step: own}')),
      'layers/host-node-c/scripts.yaml': 'own: {check: "true", apply: "true"}\n',
    },
    /stage clients, rollout entry step own: /u,
  ],
  [
    'a Node that is not declared',
    update(procedure('{use: service}', '{node: node-z}')),
    /stage clients: selects no Node/u,
  ],
  [
    'a tag no Node has',
    update(procedure('{use: service}', '{tag: none}')),
    /stage clients: selects no Node/u,
  ],
  [
    'a declaration listed in two stages for one Node',
    update(
      procedure('{use: service}'),
      procedure('{package: "apt:jq"}', '{node: node-b}', 'second'),
    ),
    /stage second, rollout entry package apt:jq: .*node-b.*stage clients of procedure update/u,
  ],
  [
    'a declaration listed in two procedures for one Node',
    {
      ...update(procedure('{use: service}')),
      'fleet/procedures/zeta.yaml': `stages:\n${procedure('{file: "~/bin/service"}')}`,
    },
    /zeta\.yaml.*rollout entry file ~\/bin\/service: .*stage clients of procedure update/u,
  ],
  [
    'a listed package that updates itself',
    {
      ...update(procedure('{package: "apt:jq"}')),
      'layers/tag-client/recipes.yaml': '',
      'layers/tag-client/packages.yaml': auto,
    },
    /rollout entry package apt:jq: .*autoUpdate: true on node-a/u,
  ],
  [
    'an entry in two stages that share a Node without it',
    {
      ...nodes,
      'fleet/hosts/node-b.yaml': 'name: node-b\nos: debian\ntags: [client, other]\n',
      'fleet/hosts/node-c.yaml': 'name: node-c\nos: debian\ntags: [other]\n',
      'layers/tag-client/recipes.yaml': '',
      'layers/host-node-a/packages.yaml': 'items: [{manager: apt, name: jq}]\n',
      'layers/host-node-c/packages.yaml': 'items: [{manager: apt, name: jq}]\n',
      ...update(
        procedure('{package: "apt:jq"}'),
        procedure('{package: "apt:jq"}', '{tag: other}', 'second'),
      ),
    },
    /stage second, rollout entry package apt:jq: .*node-b.*stage clients of procedure update/u,
  ],
  [
    'a file that does not read',
    { 'fleet/procedures/broken.yaml': 'stages: [' },
    /fleet\/procedures\/broken\.yaml is invalid/u,
  ],
  [
    'a procedure file without its .yaml ending',
    { 'fleet/procedures/update.yml': 'stages: []' },
    /fleet\/procedures\/update\.yml is invalid.*update\.yaml/u,
  ],
])('%s refuses every plan, naming the file', async (_what, files, message) => {
  const failed = readRollouts(checkout({ ...service, ...files }));
  await expect(failed).rejects.toThrow('fleet/procedures/');
  await expect(failed).rejects.toThrow(message);
});

test('the same declaration can be listed in two stages that share no Node that declares it', async () => {
  const split = update(
    procedure('{use: service}', '{node: node-a}'),
    procedure('{use: service}', '{node: node-b}', 'second'),
  );
  const stages = await readRollouts(checkout({ ...service, ...split }));
  expect(stages.map(({ nodes: selected }) => [...selected.keys()])).toEqual([
    ['node-a'],
    ['node-b'],
  ]);
});

test('a Node that does not compose refuses every plan, naming the procedure, the stage and the Node', async () => {
  const repo = checkout({
    ...service,
    ...update(procedure('{use: service}')),
    'layers/host-node-b/scripts.yaml': 'own: {check: test -f own}\n',
  });
  await expect(readRollouts(repo)).rejects.toThrow(
    /^stage clients of procedure update selects node-b, which does not compose: layers\/host-node-b\/scripts\.yaml: own is invalid: .*requires apply/u,
  );
});
