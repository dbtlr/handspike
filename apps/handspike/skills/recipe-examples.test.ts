import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { hub } from '@handspike/hub/src/application.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { effectiveRecipes } from '../evals/recipes/effective.js';
import { effectiveProcedures } from '../evals/recipes/procedures.js';
import { examplesIn, skill } from './examples.js';

/** The skill's own Markdown files, leaving out the command references an install generates. */
function markdownFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.md') && !path.startsWith(join('references', 'commands')))
    .map((path) => join(folder, path))
    .toSorted();
}

/** A Node that reaches every scope the example uses, for an example that declares none. */
function defaultHost(paths: string[]): string {
  const layers = paths.map((path) => path.split('/')[1] ?? '');
  const tags = [...new Set(layers.filter((layer) => layer.startsWith('tag-')))].map((layer) =>
    layer.slice('tag-'.length),
  );
  const os = layers.includes('os-debian') ? 'debian' : 'darwin';
  return `name: node-a\nos: ${os}\ntags: [${tags.join(', ')}]\n`;
}

const examples = markdownFiles(skill).map((path) => ({
  name: relative(skill, path),
  example: examplesIn(readFileSync(path, 'utf8')),
}));

test('the skill holds examples in every file but the command references', () => {
  expect(examples.map(({ name }) => name)).toEqual([
    'SKILL.md',
    'references/agent-skills.md',
    'references/composition.md',
    'references/files.md',
    'references/harnesses.md',
    'references/jobs.md',
    'references/keys.md',
    'references/packages.md',
    'references/procedures.md',
    'references/recipes.md',
    'references/scripts.md',
    'references/shell-and-git.md',
    'references/workspaces.md',
  ]);
});

test.each(examples)('every YAML block in $name names its file in the checkout', ({ example }) => {
  expect(example.uncaptioned).toBe(0);
  for (const path of example.files.keys()) {
    expect(path).toMatch(/^(fleet\/(hosts|procedures)|layers\/[a-z0-9-]+)\//);
  }
});

test.each(examples)('the example checkout in $name composes for each Node', async ({ example }) => {
  const checkout = makeScratchDirectory('recipe-example');
  const files = new Map(example.files);
  if (![...files.keys()].some((path) => path.startsWith('fleet/hosts/'))) {
    files.set('fleet/hosts/node-a.yaml', defaultHost([...files.keys()]));
  }
  for (const [path, text] of files) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  const recipes = await effectiveRecipes(checkout);
  expect(Object.keys(recipes).length).toBeGreaterThan(0);
  // A procedure the example declares must be one the Hub can plan on the example's own Nodes.
  const declared = [...files.keys()].filter((path) => path.startsWith('fleet/procedures/'));
  expect(Object.keys(await effectiveProcedures(checkout))).toHaveLength(declared.length);
  // The step the skill names before planning passes it. It may warn, because a Node made up here can
  // run another system than the example is for.
  const checking = mockProcess({ argv: ['fleet', 'check', '--fleet', checkout] });
  expect(await hub.run({ process: checking })).toBe(0);
  expect(JSON.parse(checking.stdout.text)).toMatchObject({ refusals: [] });
});
