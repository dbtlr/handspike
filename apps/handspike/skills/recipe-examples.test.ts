import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { effectiveRecipes } from '../evals/recipes/effective.js';

// Each Markdown file of the recipe skill holds one example checkout. A file's caption, a line
// such as `layers/base/files.yaml`: right above a fenced block, gives the block's path in it.

const skill = join(import.meta.dirname, 'handspike-recipes');

/** The skill's own Markdown files, leaving out the command references an install generates. */
function markdownFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.md') && !path.startsWith(join('references', 'commands')))
    .map((path) => join(folder, path))
    .toSorted();
}

type Example = { files: Map<string, string>; uncaptioned: number };

function examplesIn(markdown: string): Example {
  const lines = markdown.split('\n');
  const files = new Map<string, string>();
  let uncaptioned = 0;
  for (let index = 0; index < lines.length; index++) {
    const fence = /^```(\w*)$/.exec(lines[index] ?? '');
    if (fence === null) {
      continue;
    }
    const end = lines.indexOf('```', index + 1);
    const body = lines.slice(index + 1, end).join('\n');
    const caption = /^`([^`]+)`:$/.exec(lines[index - 1] ?? '');
    if (caption?.[1] === undefined) {
      uncaptioned += fence[1] === 'yaml' ? 1 : 0;
    } else {
      if (files.has(caption[1])) {
        throw new Error(`${caption[1]} appears twice`);
      }
      files.set(caption[1], `${body}\n`);
    }
    index = end;
  }
  return { files, uncaptioned };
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
    'references/composition.md',
    'references/files.md',
    'references/jobs.md',
    'references/keys.md',
    'references/packages.md',
    'references/scripts.md',
  ]);
});

test.each(examples)('every YAML block in $name names its file in the checkout', ({ example }) => {
  expect(example.uncaptioned).toBe(0);
  for (const path of example.files.keys()) {
    expect(path).toMatch(/^(fleet\/hosts|layers\/[a-z0-9-]+)\//);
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
});
