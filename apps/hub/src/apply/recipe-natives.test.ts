import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planViewSchema } from '@handspike/api/requests.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { scriptDigest, scriptThing } from '@handspike/engine/formulas/scripts.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode, planView } from './plan.js';

// A recipe's files, links and shared settings reach the plan as ordinary native operations. Each
// names its resolved target, says which uses placed it, and waits for the steps it references.

const node = nodeIdentitySchema.parse('node-a');

const recipes = `recipes:
  git-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "\${path}", REMOTE: "\${remote}"}
        check: 'test -d "$DIR/.git"'
        apply: 'git clone -- "$REMOTE" "$DIR"'
    expose:
      directory: {value: "~/\${path}", requires: [clone]}
  development-project:
    inputs: [path, remote]
    use:
      source: {recipe: git-checkout, with: {path: "\${path}", remote: "\${remote}"}}
    expose:
      source: source.directory
  app-config:
    inputs: [directory]
    files:
      "\${directory}/app.toml": {content: "name = 1\\n"}
      "~/.config/app/current": {link: "\${directory}"}
    keys:
      editor:
        path: "\${directory}/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: [lint]
  configured-project:
    inputs: [path, remote]
    use:
      source: {recipe: git-checkout, with: {path: "\${path}", remote: "\${remote}"}}
      config: {recipe: app-config, with: {directory: {ref: source.directory}}}
`;

const forms = {
  added: `use:
  api:
    recipe: development-project
    with: {path: projects/api, remote: https://example.com/org/api.git}
    compose:
      config: {recipe: app-config, with: {directory: {ref: source}}}
`,
  nested: `use:
  api:
    recipe: configured-project
    with: {path: projects/api, remote: https://example.com/org/api.git}
`,
};

const fleet = (uses: string, extra: Record<string, string> = {}) =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\n',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': uses,
    ...extra,
  });

const formulas = [
  { name: 'files.file', version: 4 },
  { name: 'files.link', version: 2 },
  { name: 'settings.key', version: 3 },
  { name: 'scripts.step', version: 2 },
  { name: 'scripts.outputs', version: 1 },
];

async function outcome(checkout: string, observed?: Record<string, unknown>, sudo = false) {
  const database = openDatabase(join(makeScratchDirectory('hub-recipe-natives'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, node, at(0));
  const reporter = nodeReporter(database, node);
  reporter.report({ formulas });
  reporter.report({
    formulas,
    observed: {
      keys: { data: { keys: [] }, provider: 'keys', status: 'captured', summary: '' },
      ...observed,
    },
  });
  return planNode({ checkout, database, now: () => at(5) }, node, 'operator', { sudo });
}

async function plan(checkout: string, observed?: Record<string, unknown>) {
  const planned = await outcome(checkout, observed);
  if (planned.kind !== 'planned') {
    throw new Error(`no plan: ${JSON.stringify(planned)}`);
  }
  return planViewSchema.parse(planView(planned.plan));
}

const file = 'files.file:~/projects/api/app.toml';
const link = 'files.link:~/.config/app/current';
const key = 'settings.key:["~/projects/api/settings.json",["extensions"]]';
const clone = scriptThing('api.source.clone');

test('the plan names each resolved target, the use that placed it and the clone it waits for', async () => {
  const view = await plan(fleet(forms.added));
  const byId = new Map(view.run.map((each) => [each.operation.id, each]));
  for (const id of [file, link, key]) {
    expect(byId.get(id)?.operation.requires).toEqual([clone]);
  }
  expect(byId.get(file)?.trace).toEqual({
    at: `recipes.app-config.files.\${directory}/app.toml`,
    requires: [
      {
        step: 'api.source.clone',
        through: [
          'recipes.git-checkout.expose.directory',
          'recipes.development-project.expose.source',
          'use.api.compose.config.with.directory',
        ],
      },
    ],
    uses: [
      { at: 'use.api', recipe: 'development-project', recipeScopes: ['base'], scopes: ['tag-dev'] },
      {
        at: 'use.api.compose.config',
        recipe: 'app-config',
        recipeScopes: ['base'],
        scopes: ['tag-dev'],
      },
    ],
  });
  expect(byId.get(key)?.trace?.at).toBe('recipes.app-config.keys.editor');
  expect(byId.get(link)?.trace?.at).toBe('recipes.app-config.files.~/.config/app/current');
  const text = describePlan(view).join('\n');
  expect(text).toContain(
    `  write ~/projects/api/app.toml\n    placed by use.api in tag-dev (recipe development-project from base) › use.api.compose.config in tag-dev (recipe app-config from base), at recipes.app-config.files.\${directory}/app.toml\n    waits for api.source.clone through recipes.git-checkout.expose.directory › recipes.development-project.expose.source › use.api.compose.config.with.directory`,
  );
  expect(text).toContain('api.config.editor in ~/projects/api/settings.json');
  // The trace names places. The resolved paths, the remote and the content stay out of it.
  const shown = JSON.stringify(view.run.map(({ trace }) => trace));
  for (const value of ['projects/api', 'example.com', 'name = 1', 'lint']) {
    expect(shown).not.toContain(value);
  }
});

/** Each operation's target, its requirements and the steps its trace says it waits for. */
const shape = async (uses: string) =>
  (await plan(fleet(uses))).run
    .map(({ operation, trace }) => ({
      id: operation.id,
      requires: operation.requires,
      waits: trace?.requires.map(({ step }) => step),
    }))
    .toSorted((a, b) => a.id.localeCompare(b.id));

test('a nested recipe and a per-use addition plan the same targets and prerequisites', async () => {
  expect(await shape(forms.nested)).toEqual(await shape(forms.added));
});

test('a held clone holds every declaration that waits for it, and each keeps its trace', async () => {
  const checkout = fleet(forms.added, {
    'layers/base/recipes.yaml': recipes.replace(
      "        check: 'test -d",
      "        elevation: sudo\n        check: 'test -d",
    ),
  });
  const planned = await outcome(checkout);
  if (planned.kind !== 'planned') {
    throw new Error(JSON.stringify(planned));
  }
  const view = planViewSchema.parse(planView(planned.plan));
  expect(view.run).toEqual([]);
  expect(view.held.map(({ id, reason }) => [id, reason])).toEqual([
    [file, { kind: 'requires-held', operation: clone }],
    [link, { kind: 'requires-held', operation: clone }],
    [key, { kind: 'requires-held', operation: clone }],
    [clone, { kind: 'attended' }],
  ]);
  expect(view.held.find(({ id }) => id === file)?.trace?.requires).toEqual([
    expect.objectContaining({ step: 'api.source.clone' }),
  ]);
});

test('a settled clone is not sent again, and the file waits for nothing', async () => {
  const checkout = fleet(forms.added);
  const composed = await compose(
    checkout,
    hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }),
  );
  const steps = [...composed.scripts.values()].map(
    ({ needsFacts: _facts, prerequisites: _after, ...step }) => ({
      digest: scriptDigest(step),
      status: 'settled',
      thing: scriptThing(step.name),
    }),
  );
  const view = await plan(checkout, {
    scripts: { data: { steps }, provider: 'scripts', status: 'captured', summary: '' },
  });
  expect(view.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [file, []],
    [link, []],
    [key, []],
  ]);
  // The trace still explains what the declaration would wait for.
  expect(view.run[0]?.trace?.requires.map(({ step }) => step)).toEqual(['api.source.clone']);
});

test('a recheck of a settled clone stays in the run while a write waits for it', async () => {
  // The clone is settled, and a sudo step that consumes it is held. The recheck the held step
  // would use is dropped, unless a write in the run waits for it.
  const checkout = fleet(
    forms.added.replace(
      '      config:',
      '      setup: {recipe: root-setup, with: {directory: {ref: source}}}\n      config:',
    ),
    {
      'layers/base/recipes.yaml': `${recipes}  root-setup:
    inputs: [directory]
    steps:
      own: {elevation: sudo, inputs: {DIR: "\${directory}"}, check: "exit 1", apply: "exit 0"}
`,
    },
  );
  const composed = await compose(
    checkout,
    hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }),
  );
  const steps = [...composed.scripts.values()]
    .filter(({ name }) => name === 'api.source.clone')
    .map(({ needsFacts: _facts, prerequisites: _after, ...step }) => ({
      digest: scriptDigest(step),
      status: 'settled',
      thing: scriptThing(step.name),
    }));
  const view = await plan(checkout, {
    scripts: { data: { steps }, provider: 'scripts', status: 'captured', summary: '' },
  });
  expect(view.held.map(({ id }) => id)).toEqual([scriptThing('api.setup.own')]);
  const sent = new Set(view.run.map(({ operation }) => operation.id));
  expect(sent).toContain(clone);
  expect(view.run.find(({ operation }) => operation.id === file)?.operation.requires).toEqual([
    clone,
  ]);
});

test.each([
  [
    'a destination outside the home folder',
    { 'layers/base/recipes.yaml': recipes.replace(`"\${directory}/app.toml"`, '"/etc/app.toml"') },
    /use\.api\.compose\.config at recipes\.app-config\.files\.\/etc\/app\.toml.*must be under ~\//u,
  ],
  [
    'a destination files.yaml also declares',
    {
      'layers/host-node-a/files.yaml': '~/projects/api/app.toml: {mode: "0600"}\n',
      'layers/host-node-a/files/projects/api/app.toml': 'x',
    },
    /~\/projects\/api\/app\.toml is declared in layers\/host-node-a and by use\.api\.compose\.config at recipes\.app-config\.files/u,
  ],
])('refuses %s before any apply', async (_case, extra, error) => {
  const refused = await outcome(fleet(forms.added, extra));
  expect(refused).toMatchObject({ kind: 'refused', refusal: { kind: 'planning-failed' } });
  expect(JSON.stringify(refused)).toMatch(error);
});

test('files.yaml and keys.yaml declarations plan with no trace and no requirement', async () => {
  const view = await plan(
    writeCheckout({
      'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
      'layers/base/files/.vimrc': 'set number\n',
      'layers/base/keys.yaml':
        'theme: {path: ~/.config/t.json, format: json, key: [theme], hold: enforce, value: dark}\n',
    }),
  );
  expect(view.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    ['files.file:~/.vimrc', []],
    ['settings.key:["~/.config/t.json",["theme"]]', []],
  ]);
  for (const each of view.run) {
    expect(each).not.toHaveProperty('trace');
  }
});
