import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';

// A recipe declares packages beside its steps. The Hub places them as ordinary package items, and
// a step, file, link or key that takes a reference requiring a package waits for it.

function checkout(files: Record<string, string>) {
  const repo = makeScratchDirectory('recipe-packages');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }));
}

const library = `recipes:
  node-runtime:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "\${version}"}
      git: {manager: apt, name: git, autoUpdate: true, version: latest}
    expose:
      runtime: {value: "node@\${version}", requires: [node]}
  service:
    inputs: [runtime]
    steps:
      start:
        inputs: {RUNTIME: "\${runtime}"}
        check: 'systemctl is-active web'
        apply: 'systemctl start web'
  independent:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "\${version}"}
    steps:
      start:
        check: 'systemctl is-active web'
        apply: 'systemctl start web'
  nested-service:
    inputs: [version]
    use:
      runtime: {recipe: node-runtime, with: {version: "\${version}"}}
      web: {recipe: service, with: {runtime: {ref: runtime.runtime}}}
  runtime-config:
    inputs: [runtime]
    files:
      "~/.config/web/runtime": {content: "\${runtime}\\n"}
      "~/.config/web/other": {content: "on\\n"}
    keys:
      editor:
        path: "~/.config/web/settings.json"
        format: json
        key: [runtime]
        hold: enforce
        value: "\${runtime}"
`;

const forms = {
  nested: `use:
  site:
    recipe: nested-service
    with: {version: "22"}
`,
  added: `use:
  runtime:
    recipe: node-runtime
    with: {version: "22"}
    compose:
      web: {recipe: service, with: {runtime: {ref: runtime}}}
`,
};

const fleet = (uses: string, extra: Record<string, string> = {}) =>
  checkout({ 'layers/base/recipes.yaml': library, 'layers/tag-dev/recipes.yaml': uses, ...extra });

/** The message that refuses the fleet. */
async function refused(uses: string, extra: Record<string, string> = {}) {
  try {
    await fleet(uses, extra);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected a refusal');
}

const node22 = { manager: 'mise', name: 'node', state: 'present', version: '22' };

test('a nested use and an addition place the same package and make the step wait for it', async () => {
  for (const [form, step] of [
    ['nested', 'site.web.start'],
    ['added', 'runtime.web.start'],
  ] as const) {
    const composed = await fleet(forms[form]);
    expect(composed.packages?.items).toEqual([
      node22,
      { manager: 'apt', name: 'git', state: 'present', version: 'latest', autoUpdate: true },
    ]);
    expect(composed.scripts.get(step)?.packagePrerequisites).toEqual(['mise:node']);
    expect(composed.scripts.get(step)?.prerequisites).toBeUndefined();
    const trace = composed.packages?.sources.get('mise:node');
    expect(trace?.placements).toHaveLength(1);
    expect(trace?.placements[0]?.at).toBe('recipes.node-runtime.packages.node');
    // The package placement names the use, never the version it carries.
    expect(JSON.stringify(trace)).not.toContain('"22"');
    // The step's trace names the package and the reference that carried it.
    const waits = composed.placements.get(step)?.requires;
    expect(waits).toHaveLength(1);
    expect(waits?.[0]).toMatchObject({ step: 'mise:node', kind: 'package' });
    expect(waits?.[0]?.through[0]).toBe('recipes.node-runtime.expose.runtime');
  }
});

test('a step that takes no such reference does not wait, whatever the recipe declares', async () => {
  const composed = await fleet(`use:
  site: {recipe: independent, with: {version: "22"}}
`);
  expect(composed.packages?.items).toEqual([node22]);
  expect(composed.scripts.get('site.start')?.packagePrerequisites).toBeUndefined();
  expect(composed.placements.get('site.start')?.requires).toEqual([]);
});

test('a recipe file and key whose text names the input wait for the package', async () => {
  const composed = await fleet(`use:
  runtime:
    recipe: node-runtime
    with: {version: "22"}
    compose:
      config: {recipe: runtime-config, with: {runtime: {ref: runtime}}}
`);
  const waits = (placement: { requires: { step: string; kind?: string }[] } | undefined) =>
    placement?.requires.map(({ step, kind }) => `${kind}:${step}`);
  expect(waits(composed.nativePlacements?.files.get('~/.config/web/runtime'))).toEqual([
    'package:mise:node',
  ]);
  expect(waits(composed.nativePlacements?.files.get('~/.config/web/other'))).toEqual([]);
  expect(waits(composed.nativePlacements?.keys.get('runtime.config.editor'))).toEqual([
    'package:mise:node',
  ]);
});

test('two uses that declare one package identically place it once and the plan names both', async () => {
  const composed = await fleet(`use:
  one: {recipe: node-runtime, with: {version: "22"}}
  two: {recipe: node-runtime, with: {version: "22"}}
`);
  expect(composed.packages?.items.filter(({ name }) => name === 'node')).toEqual([node22]);
  expect(
    composed.packages?.sources.get('mise:node')?.placements.map(({ uses }) => uses[0]?.at),
  ).toEqual(['use.one', 'use.two']);
});

test('a use and packages.yaml that declare one package identically place it once', async () => {
  const composed = await fleet(
    `use:
  one: {recipe: node-runtime, with: {version: "22"}}
`,
    {
      'layers/base/packages.yaml':
        'items:\n  - {manager: mise, name: node, version: "22"}\n  - {manager: apt, name: git, version: latest, autoUpdate: true}\n',
    },
  );
  expect(composed.packages?.items.filter(({ name }) => name === 'node')).toEqual([node22]);
  expect(composed.packages?.sources.get('mise:node')).toMatchObject({
    declaredIn: ['base'],
    placements: [{ uses: [{ at: 'use.one' }] }],
  });
});

test('conflicting declarations of one package are refused, naming both sources', async () => {
  const twoUses = await refused(`use:
  one: {recipe: node-runtime, with: {version: "22"}}
  two: {recipe: node-runtime, with: {version: "20"}}
`);
  expect(twoUses).toContain('mise:node');
  expect(twoUses).toContain('use.one');
  expect(twoUses).toContain('use.two');
  const withFile = await refused(
    `use:
  one: {recipe: node-runtime, with: {version: "22"}}
`,
    { 'layers/base/packages.yaml': 'items:\n  - {manager: mise, name: node, version: "20"}\n' },
  );
  expect(withFile).toContain('use.one');
  expect(withFile).toContain('layers/base/packages.yaml');
});

test('a recipe refuses what packages.yaml would refuse, at the place it is declared', async () => {
  const bad = (item: string) =>
    refused(`use:\n  site: {recipe: broken, with: {}}\n`, {
      'layers/base/recipes.yaml': `recipes:\n  broken:\n    packages:\n      thing: ${item}\n`,
    });
  expect(await bad('{manager: apt, name: Not_Valid}')).toContain('recipes.broken.packages.thing');
  expect(await bad('{manager: brew, name: git, version: "1"}')).toContain(
    'recipes.broken.packages.thing',
  );
  expect(await bad('{manager: mise, name: node, flavour: x}')).toMatch(
    /recipes\.broken\.packages\.thing.*flavour/u,
  );
  expect(await bad('{manager: yum, name: git}')).toContain('recipes.broken.packages.thing');
  expect(await bad('{manager: mise, name: node, autoUpdate: true}')).toContain('autoUpdate');
});

test('a package, step, key, use and addition cannot share a name', async () => {
  const clash = (recipe: string, uses = 'use:\n  site: {recipe: clash}\n') =>
    refused(uses, { 'layers/base/recipes.yaml': `recipes:\n  clash:\n${recipe}` });
  const pkg = '    packages:\n      same: {manager: apt, name: git}\n';
  const step = (name: string) => `    steps:\n      ${name}: {check: "true", apply: "true"}\n`;
  expect(await clash(pkg + step('same'))).toMatch(/packages\.same.*same is also a step/u);
  expect(
    await clash(
      `${pkg}    keys:\n      same: {path: ~/a.json, format: json, key: [a], hold: enforce, value: 1}\n`,
    ),
  ).toMatch(/keys\.same.*also a package/u);
  expect(
    await clash(
      `${pkg}    use:\n      same: {recipe: other}\n  other:\n    steps:\n      s: {check: "true", apply: "true"}\n`,
    ),
  ).toMatch(/use\.same.*also a package/u);
  expect(
    await clash(
      pkg,
      'use:\n  site:\n    recipe: clash\n    compose:\n      same: {recipe: clash}\n',
    ),
  ).toMatch(/use\.site\.compose\.same.*package/u);
});

test('expose requires names a package of the recipe, and refuses an unknown or absent one', async () => {
  const exposing = (requires: string, extra = '') =>
    refused(`use:\n  site: {recipe: exposing}\n`, {
      'layers/base/recipes.yaml': `recipes:
  exposing:
    packages:
      node: {manager: mise, name: node}
      old: {manager: apt, name: git, state: absent}
${extra}    expose:
      runtime: {value: x, requires: [${requires}]}
`,
    });
  expect(await exposing('nope')).toMatch(/recipes\.exposing\.expose\.runtime\.requires.*nope/u);
  expect(await exposing('old')).toMatch(/expose\.runtime\.requires.*old.*absent/u);
});

test('a package whose text names a reference that waits for something is refused', async () => {
  const message = await refused(
    `use:
  runtime: {recipe: node-runtime, with: {version: "22"}}
  site: {recipe: derived, with: {runtime: {ref: runtime.runtime}}}
`,
    {
      'layers/base/recipes.yaml': `${library}  derived:
    inputs: [runtime]
    packages:
      copy: {manager: apt, name: "tool-\${runtime}", version: latest}
`,
    },
  );
  expect(message).toMatch(/recipes\.derived\.packages\.copy.*waits/u);
});
