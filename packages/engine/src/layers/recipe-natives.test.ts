import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';
import type { Composed } from './compose.js';

// A recipe declares files, links and shared settings beside its steps. The Hub places them as
// ordinary native declarations, each waiting for the steps its references require.

function checkout(files: Record<string, string>) {
  const repo = makeScratchDirectory('recipe-natives');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  return compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }));
}

// The fleet's own recipes. A checkout's path is relative to the home folder, where steps run.
const library = `recipes:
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
    inputs: [directory, name]
    files:
      "\${directory}/app.toml": {content: "name = \\"\${name}\\"\\n", mode: "0600"}
      "~/.config/app/current": {link: "\${directory}"}
      "~/.config/app/\${name}.flag": {content: "on\\n"}
    keys:
      editor:
        path: "\${directory}/.vscode/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: ["\${name}.lint"]
  configured-project:
    inputs: [path, remote]
    use:
      source: {recipe: git-checkout, with: {path: "\${path}", remote: "\${remote}"}}
      config: {recipe: app-config, with: {directory: {ref: source.directory}, name: api}}
`;

const forms = {
  added: `use:
  api:
    recipe: development-project
    with: {path: projects/api, remote: https://example.com/org/api.git}
    compose:
      config: {recipe: app-config, with: {directory: {ref: source}, name: api}}
`,
  nested: `use:
  api:
    recipe: configured-project
    with: {path: projects/api, remote: https://example.com/org/api.git}
`,
};

const fleet = (uses: string, extra: Record<string, string> = {}) =>
  checkout({
    'layers/base/recipes.yaml': library,
    'layers/tag-dev/recipes.yaml': uses,
    ...extra,
  });

/** What a Node gets from the recipes: targets, contents, settings and what each waits for. */
function natives(composed: Composed) {
  const waits = (placement: { requires: { step: string }[] } | undefined) =>
    placement?.requires.map(({ step }) => step);
  return {
    entries: Object.fromEntries(composed.entries),
    contents: Object.fromEntries(
      [...(composed.recipeFiles ?? new Map())].map(([path, { content }]) => [path, content]),
    ),
    keys: Object.fromEntries(composed.keys ?? new Map()),
    fileWaits: Object.fromEntries(
      [...(composed.nativePlacements?.files ?? new Map())].map(([path, p]) => [path, waits(p)]),
    ),
    keyWaits: Object.fromEntries(
      [...(composed.nativePlacements?.keys ?? new Map())].map(([name, p]) => [name, waits(p)]),
    ),
  };
}

test('a recipe places files, a link and a shared setting that wait for the checkout they name', async () => {
  const composed = await fleet(forms.added);
  expect(natives(composed)).toEqual({
    entries: {
      '~/projects/api/app.toml': { mode: 0o600 },
      '~/.config/app/current': { link: '~/projects/api' },
      '~/.config/app/api.flag': {},
    },
    contents: {
      '~/projects/api/app.toml': 'name = "api"\n',
      '~/.config/app/api.flag': 'on\n',
    },
    keys: {
      'api.config.editor': {
        path: '~/projects/api/.vscode/settings.json',
        format: 'json',
        key: ['extensions'],
        hold: 'contain',
        value: ['api.lint'],
      },
    },
    // Only the declarations whose text names the checkout wait for the clone.
    fileWaits: {
      '~/projects/api/app.toml': ['api.source.clone'],
      '~/.config/app/current': ['api.source.clone'],
      '~/.config/app/api.flag': [],
    },
    keyWaits: { 'api.config.editor': ['api.source.clone'] },
  });
  // A trace names places, never the values they carry.
  const placement = composed.nativePlacements?.files.get('~/projects/api/app.toml');
  expect(placement).toEqual({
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
  expect(composed.nativePlacements?.keys.get('api.config.editor')?.at).toBe(
    'recipes.app-config.keys.editor',
  );
  expect(JSON.stringify([...(composed.nativePlacements?.files.values() ?? [])])).not.toContain(
    'projects/api',
  );
});

test('a declaration in a nested recipe and one in an addition place the same targets and prerequisites', async () => {
  expect(natives(await fleet(forms.nested))).toEqual(natives(await fleet(forms.added)));
});

test('a recipe with no use places nothing, and its declarations are still checked', async () => {
  const composed = await checkout({ 'layers/base/recipes.yaml': library });
  expect(natives(composed)).toEqual({
    entries: {},
    contents: {},
    keys: {},
    fileWaits: {},
    keyWaits: {},
  });
  await expect(
    checkout({
      'layers/base/recipes.yaml': `recipes:\n  broken:\n    files:\n      "~/\${missing}": {content: x}\n`,
    }),
  ).rejects.toThrow(/recipes\.broken\.files\.~\/\$\{missing\}.*unknown input missing/u);
});

test('recipe text writes a literal ${ with $${, and cannot name a fleet variable', async () => {
  const composed = await checkout({
    'layers/base/variables.yaml': 'theme: dark\n',
    'layers/base/recipes.yaml': `recipes:
  shell:
    files:
      "~/.profile.d/path.sh": {content: "export PATH=$\${HOME}/bin:$PATH\\n"}
use:
  sh: {recipe: shell}
`,
  });
  expect(composed.recipeFiles?.get('~/.profile.d/path.sh')?.content).toBe(
    `export PATH=\${HOME}/bin:$PATH\n`,
  );
  await expect(
    checkout({
      'layers/base/variables.yaml': 'theme: dark\n',
      'layers/base/recipes.yaml': `recipes:\n  t:\n    files:\n      "~/.theme": {content: "\${theme}"}\nuse:\n  t: {recipe: t}\n`,
    }),
  ).rejects.toThrow(/unknown input theme/u);
});

const one = (declaration: string, extra: Record<string, string> = {}) =>
  checkout({
    'layers/base/recipes.yaml': `recipes:
  part:
    inputs: [where]
${declaration}
use:
  web: {recipe: part, with: {where: "~/site"}}
`,
    ...extra,
  });

test.each([
  [
    'a template flag',
    `    files:\n      "\${where}/a": {content: x, template: true}`,
    /recipes\.part\.files\.\$\{where\}\/a.*template has no meaning in a recipe.*input/u,
  ],
  [
    'a file with no content',
    `    files:\n      "\${where}/a": {mode: "0600"}`,
    /recipes\.part\.files\.\$\{where\}\/a/u,
  ],
  [
    'a destination outside the home folder',
    `    files:\n      "/etc/\${where}": {content: x}`,
    /use\.web.*recipes\.part\.files\.\/etc\/\$\{where\}.*under ~\//u,
  ],
  [
    'a destination with a .. part',
    `    files:\n      "\${where}/../a": {content: x}`,
    /use\.web.*recipes\.part\.files\.\$\{where\}\/\.\.\/a.*\.\. part/u,
  ],
  [
    'two destinations that are one path',
    `    files:\n      "\${where}/a": {content: x}\n      "\${where}//a": {content: y}`,
    /~\/site\/a.*recipes\.part\.files\.\$\{where\}\/a.*recipes\.part\.files\.\$\{where\}\/\/a/u,
  ],
  [
    'a file beneath a link the recipe declares',
    `    files:\n      "\${where}": {link: ~/elsewhere}\n      "\${where}/a": {content: x}`,
    /~\/site\/a.*use\.web.*under the declared link ~\/site/u,
  ],
  [
    'a key outside the home folder',
    '    keys:\n      k: {path: "/etc/x.json", format: json, key: [a], hold: enforce, value: 1}',
    /use\.web.*recipes\.part\.keys\.k.*under ~\//u,
  ],
  [
    'a key in a file the recipe writes whole',
    `    files:\n      "\${where}/s.json": {content: "{}"}\n    keys:\n      k: {path: "\${where}/s.json", format: json, key: [a], hold: enforce, value: 1}`,
    /web\.k at ~\/site\/s\.json.*also managed as a whole file/u,
  ],
  [
    'state absent beside content',
    `    files:\n      "\${where}/a": {state: absent, content: x}`,
    /recipes\.part\.files\.\$\{where\}\/a/u,
  ],
])('refuses %s before any apply', async (_case, declaration, error) => {
  await expect(one(declaration)).rejects.toThrow(error);
});

test.each([
  [
    'a destination that files.yaml declares',
    {
      'layers/tag-dev/files.yaml': '~/site/a: {mode: "0600"}\n',
      'layers/tag-dev/files/site/a': 'x',
    },
    /~\/site\/a.*layers\/tag-dev.*use\.web at recipes\.part\.files\.\$\{where\}\/a/u,
  ],
  [
    'a destination beneath a files.yaml link',
    { 'layers/base/files.yaml': '~/site: {link: ~/elsewhere}\n' },
    /~\/site\/a.*use\.web.*under the declared link ~\/site/u,
  ],
  [
    'a key that overlaps a keys.yaml key',
    {
      'layers/base/keys.yaml':
        'mine: {path: ~/site/s.json, format: json, key: [a, b], hold: enforce, value: 2}\n',
    },
    /web\.k at ~\/site\/s\.json overlaps the key of mine/u,
  ],
  [
    'a keys.yaml key in a file the recipe writes whole',
    {
      'layers/base/keys.yaml':
        'mine: {path: ~/site/a, format: json, key: [a], hold: enforce, value: 2}\n',
    },
    /mine at ~\/site\/a is also managed as a whole file.*use\.web at recipes\.part\.files/u,
  ],
  [
    'a keys.yaml key with the name a recipe key is placed under',
    {
      'layers/base/keys.yaml':
        'web.k: {path: ~/other.json, format: json, key: [a], hold: enforce, value: 2}\n',
    },
    /use\.web at recipes\.part\.keys\.k.*web\.k is also a key in keys\.yaml/u,
  ],
])('refuses %s, naming both sources', async (_case, extra, error) => {
  await expect(
    one(
      `    files:\n      "\${where}/a": {content: x}\n    keys:\n      k: {path: "\${where}/s.json", format: json, key: [a], hold: enforce, value: {b: 1}}`,
      extra,
    ),
  ).rejects.toThrow(error);
});

test.each([
  [
    'a plain copy',
    { 'layers/base/files/site/settings': 'x\n' },
    /~\/site\/settings, from layers\/base, is under the declared link ~\/site, from use\.web/u,
  ],
  [
    'rendered data',
    { 'layers/base/files/site/cfg.json.yaml': 'a: 1\n' },
    /~\/site\/cfg\.json, from layers\/base, is under the declared link ~\/site, from use\.web/u,
  ],
])(
  'refuses %s under files/ beneath a link the recipe declares, naming both sources',
  async (_case, extra, error) => {
    await expect(one(`    files:\n      "\${where}": {link: ~/elsewhere}`, extra)).rejects.toThrow(
      error,
    );
  },
);

test('two uses that write one destination are refused, naming both', async () => {
  await expect(
    checkout({
      'layers/base/recipes.yaml': `recipes:
  part:
    inputs: [where]
    files:
      "\${where}/a": {content: x}
use:
  one: {recipe: part, with: {where: "~/site"}}
  two: {recipe: part, with: {where: "~/site/"}}
`,
    }),
  ).rejects.toThrow(/~\/site\/a.*use\.one.*use\.two/u);
});

test('a recipe key beside a keys.yaml key in the same file composes', async () => {
  const composed = await one(
    `    keys:\n      k: {path: "\${where}/s.json", format: json, key: [mine], hold: contain, value: [x]}`,
    {
      'layers/base/keys.yaml':
        'theirs: {path: ~/site/s.json, format: json, key: [theirs], hold: enforce, value: 1}\n',
    },
  );
  expect([...(composed.keys?.keys() ?? [])].toSorted()).toEqual(['theirs', 'web.k']);
});

test('a configuration with no recipe natives composes as before', async () => {
  const composed = await checkout({
    'layers/base/files.yaml': '~/.a: {mode: "0600"}\n',
    'layers/base/files/.a': 'a',
    'layers/base/keys.yaml':
      'k: {path: ~/s.json, format: json, key: [a], hold: enforce, value: 1}\n',
  });
  expect(Object.fromEntries(composed.entries)).toEqual({ '~/.a': { mode: 0o600 } });
  expect(composed.recipeFiles?.size ?? 0).toBe(0);
  expect([...(composed.keys?.keys() ?? [])]).toEqual(['k']);
});
