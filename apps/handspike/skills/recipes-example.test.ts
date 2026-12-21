import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { effectiveRecipes } from '../evals/recipes/effective.js';
import { skillExample } from './examples.js';

const recipes = skillExample('references/scripts.md').files.get('layers/base/recipes.yaml')!;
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

// The skill names the steps its named recipe example places. Hold it to them.
test('the named recipe example places the steps and prerequisites the skill names', async () => {
  const checkout = makeScratchDirectory('recipes-example');
  const files = new Map(
    [...skillExample('references/scripts.md').files].filter(([path]) =>
      path.endsWith('/recipes.yaml'),
    ),
  );
  files.set('fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ntags: [dev]\n');
  for (const [path, text] of files) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  const { scripts } = (await effectiveRecipes(checkout))['node-a'] as {
    scripts: Record<string, { inputs: Record<string, unknown>; prerequisites?: string[] }>;
  };
  expect(
    Object.fromEntries(
      Object.entries(scripts).map(([name, step]) => [
        name,
        { DIR: step.inputs.DIR, after: step.prerequisites ?? [] },
      ]),
    ),
  ).toEqual({
    'api.clone': { DIR: '/srv/work/api', after: [] },
    'api.env.sync': { DIR: '/srv/work/api', after: ['api.clone'] },
    'api.editor.register': { DIR: '/srv/work/api', after: ['api.clone'] },
    'notes.register': { DIR: '/srv/documents/notes', after: [] },
  });
});

// The skill says its recipe job keeps its own name and waits for the executable and the package.
test('the recipe job example places the job the skill names, waiting for the file and the package', async () => {
  const checkout = makeScratchDirectory('recipes-job-example');
  const files = new Map([
    [
      'layers/tag-reports/recipes.yaml',
      skillExample('references/scripts.md').files.get('layers/tag-reports/recipes.yaml')!,
    ],
    ['fleet/hosts/node-a.yaml', 'name: node-a\nos: debian\ntags: [reports]\n'],
  ]);
  for (const [path, text] of files) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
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
