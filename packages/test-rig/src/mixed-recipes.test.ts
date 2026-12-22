import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { skillExample } from 'handspike/skills/examples.js';
import { expect, test } from 'vite-plus/test';

type Steps = Record<string, Record<string, unknown>>;
type Recipes = Record<string, { steps?: Steps }>;
const parse = (text: string | undefined) => Bun.YAML.parse(text ?? '');

const proven = (
  parse(
    readFileSync(join(import.meta.dirname, '../fixtures/mixed-recipes/recipes.yaml'), 'utf8'),
  ) as { recipes: Recipes }
).recipes;
const provenCheckout = proven['git-checkout']!.steps!.clone!;

// The rig runs the fixture with real Git, uv, rustup and T3 Code. The skill teaches the same steps.
test('the recipe skill teaches the steps the mixed recipe proof runs', () => {
  const page = skillExample('references/recipes.md').files.get('layers/base/recipes.yaml');
  const { recipes } = parse(page) as { recipes: Recipes };
  const { down: _down, ...clone } = provenCheckout;
  expect({
    'git-checkout': recipes['git-checkout']?.steps,
    'rustup-toolchain': recipes['rustup-toolchain']?.steps,
    't3-project': recipes['t3-project']?.steps,
    'uv-environment': recipes['uv-environment']?.steps,
  }).toEqual({
    // The skill takes the down of the checkout from its workspace example.
    'git-checkout': { clone },
    'rustup-toolchain': proven['rustup-toolchain']!.steps,
    't3-project': proven['t3-project']!.steps,
    'uv-environment': proven['uv-environment']!.steps,
  });
});

test('the workspace example removes a checkout with the down the mixed recipe proof runs', () => {
  const page = skillExample('references/workspaces.md').files.get('layers/base/repeats.yaml');
  const { workspace } = parse(page) as { workspace: { steps: Steps } };
  expect(workspace.steps.clone?.down).toBe(provenCheckout.down);
});
