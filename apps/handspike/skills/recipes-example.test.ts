import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { differences } from '../evals/recipes/compare.js';
import { effectiveRecipes } from '../evals/recipes/effective.js';
import { skillExample } from './examples.js';

const example = skillExample('references/recipes.md').files;
const recipes = example.get('layers/base/recipes.yaml')!;
const { recipes: definitions } = Bun.YAML.parse(recipes) as {
  recipes: Record<string, { steps: Record<string, { check: string; apply: string }> }>;
};

test('only a complete checkout of the declared remote lets consumers run', () => {
  const home = makeScratchDirectory('recipe-clone');
  const remote = join(home, 'remote');
  const dir = join(home, 'checkout');
  const clone = definitions['git-checkout']!.steps.clone!;
  const run = (command: string[], extra: Record<string, string> = {}) =>
    Bun.spawnSync(command, {
      cwd: home,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        DIR: dir,
        REMOTE: remote,
        ...extra,
      },
      timeout: 10000,
    }).exitCode;
  expect(run(['git', 'init', '-q', remote])).toBe(0);
  expect(
    run([
      'git',
      '-C',
      remote,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=user@example.com',
      'commit',
      '--allow-empty',
      '-qm',
      'initial',
    ]),
  ).toBe(0);
  const check = ['/bin/bash', '-c', clone.check];
  expect(run(check)).toBe(1);
  expect(run(['/bin/bash', '-c', clone.apply])).toBe(0);
  expect(run(check)).toBe(0);
  expect(run(check, { REMOTE: join(home, 'other') })).toBe(3);
  expect(run(['git', '-C', dir, 'config', '--local', 'handspike.cloning', 'true'])).toBe(0);
  expect(run(check)).toBe(3);
});

test.each([
  ['uv-environment', 'sync', 'uv', 2],
  ['t3-project', 'register', 'curl', 7],
] as const)('a failed %s inspection cannot trigger an apply', (name, step, program, code) => {
  const home = makeScratchDirectory('recipe-check');
  writeFileSync(join(home, program), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  const result = Bun.spawnSync(['/bin/bash', '-c', definitions[name]!.steps[step]!.check], {
    cwd: home,
    env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, DIR: home },
    timeout: 5000,
  });
  expect(result.exitCode).toBe(3);
});

// uv looks for a relative UV_PROJECT_ENVIRONMENT under the project. Steps run in the home folder.
test.each(['check', 'apply'] as const)(
  'the environment %s names the folder its down removes, for a project under the home folder',
  (body) => {
    const home = makeScratchDirectory('recipe-uv');
    writeFileSync(
      join(home, 'uv'),
      '#!/bin/sh\nprintf %s "$UV_PROJECT_ENVIRONMENT" > "$HOME/named"\n',
      { mode: 0o755 },
    );
    const environment = (dir: string) => {
      Bun.spawnSync(['/bin/bash', '-c', definitions['uv-environment']!.steps.sync![body]], {
        cwd: home,
        env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, DIR: dir, VENV_DIR: `${dir}/.venv` },
        timeout: 5000,
      });
      return readFileSync(join(home, 'named'), 'utf8');
    };
    expect(environment('work/api')).toBe(join(home, 'work/api/.venv'));
    expect(environment('/srv/work/api')).toBe('/srv/work/api/.venv');
  },
);

/** The page's example checkout with these Nodes, each a Debian Node with the scopes its tags name. */
function exampleFleet(nodes: Record<string, string>): string {
  const checkout = makeScratchDirectory('recipes-example');
  const files = new Map(example);
  for (const [node, tags] of Object.entries(nodes)) {
    files.set(`fleet/hosts/${node}.yaml`, `name: ${node}\nos: debian\ntags: [${tags}]\n`);
  }
  for (const [path, text] of files) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  return checkout;
}

type PlacedStep = { state: string; inputs: Record<string, unknown>; prerequisites?: string[] };
const placedSteps = async (nodes: Record<string, string>) =>
  Object.fromEntries(
    Object.entries(await effectiveRecipes(exampleFleet(nodes))).map(([node, { scripts }]) => [
      node,
      Object.fromEntries(
        Object.entries(scripts as Record<string, PlacedStep>).map(([name, step]) => [
          name,
          { state: step.state, DIR: step.inputs.DIR, after: step.prerequisites ?? [] },
        ]),
      ),
    ]),
  );

// The skill names the steps its example places. Hold it to them.
test('the example places the steps and prerequisites the skill names', async () => {
  const present = { state: 'present' };
  expect(await placedSteps({ 'node-c': 'dev' })).toEqual({
    'node-c': {
      'api.clone': { ...present, DIR: 'work/api', after: [] },
      'api.env.sync': { ...present, DIR: 'work/api', after: ['api.clone'] },
      'api.editor.register': { ...present, DIR: 'work/api', after: ['api.clone'] },
      'cli.clone': { ...present, DIR: 'work/cli', after: [] },
      'cli.tools.toolchain': { ...present, DIR: 'work/cli', after: ['cli.clone'] },
      'notes.register': { ...present, DIR: 'documents/notes', after: [] },
    },
  });
});

test('the named form places what the additions on the use place', async () => {
  const recipesOf = await effectiveRecipes(exampleFleet({ 'node-b': 'dev', 'node-c': 'dev' }));
  expect(Object.keys(recipesOf['node-b']!.scripts)).toContain('api.project.env.sync');
  const { host: _host, ...additions } = recipesOf['node-c']!;
  const { host: _named, ...named } = recipesOf['node-b']!;
  expect(
    differences({ node: { ...additions, host: {} } }, { node: { ...named, host: {} } }),
  ).toEqual([]);
});

test('the removal example removes only the registration and withdraws the notes', async () => {
  const { 'node-a': steps } = await placedSteps({ 'node-a': 'dev' });
  expect(
    Object.fromEntries(Object.entries(steps!).map(([name, { state }]) => [name, state])),
  ).toEqual({
    'api.clone': 'present',
    'api.env.sync': 'present',
    'api.editor.register': 'absent',
    'cli.clone': 'present',
    'cli.tools.toolchain': 'present',
  });
});

// The skill says its recipe job keeps its own name and waits for the executable and the package.
test('the recipe job example places the job the skill names, waiting for the file and the package', async () => {
  const checkout = exampleFleet({ 'node-a': 'reports' });
  const composed = await compose(
    checkout,
    hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['reports'] }),
  );
  expect(composed.jobs?.get('report-api')).toMatchObject({
    command: '/home/user/bin/report',
    args: ['/srv/data/api.json'],
    log: '~/report-api.log',
  });
  expect(
    composed.nativePlacements?.jobs
      .get('report-api')
      ?.requires.map(({ kind, step }) => `${kind ?? 'step'} ${step}`),
  ).toEqual(['file ~/bin/report', 'package apt:jq']);
});

test('the file, link and setting of the example wait for the checkout they sit in', async () => {
  const { requires } = (await effectiveRecipes(exampleFleet({ 'node-c': 'web' })))['node-c']!;
  expect(requires).toEqual({
    'step site.clone': [],
    'file ~/work/site/app.toml': ['step site.clone'],
    'link ~/.config/app/current': ['step site.clone'],
    'key ~/work/site/.vscode/settings.json extensions': ['step site.clone'],
  });
});
