import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { compose } from './compose.js';
import type { Script } from './scripts.js';

function checkout() {
  const repo = makeScratchDirectory('recipes');
  const host = hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] });
  function write(scope: string, text: string, file = 'recipes.yaml') {
    const dir = join(repo, 'layers', scope);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return { write, read: () => compose(repo, host) };
}

// The fleet's own building blocks. Handspike knows none of these names.
const library = `recipes:
  git-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "\${path}", REMOTE: "\${remote}"}
        check: |
          test -e "$DIR/.git" || exit 1
          # Git keeps .git when checkout fails. Only a completed clone clears this flag.
          git -C "$DIR" config --local --get handspike.cloning >/dev/null
          test "$?" = 1 || exit 3
          git -C "$DIR" config --local --get-regexp '^remote\\..*\\.url$' |
            cut -d ' ' -f 2- | grep -Fxq -- "$REMOTE" || exit 3
        apply: |
          GIT_TERMINAL_PROMPT=0 git clone -c handspike.cloning=true -- "$REMOTE" "$DIR" || exit 3
          git -C "$DIR" rev-parse --verify 'HEAD^{commit}' >/dev/null || exit 3
          git -C "$DIR" config --local --unset handspike.cloning
    expose:
      directory: {value: "\${path}", requires: [clone]}
  uv-environment:
    inputs: [directory]
    steps:
      sync:
        inputs: {DIR: "\${directory}"}
        check: |
          report=$(uv sync --locked --check --no-python-downloads --directory "$DIR" 2>&1) && exit 0
          case "$report" in
            *"error: The environment is outdated;"*) exit 2 ;;
            *) exit 3 ;;
          esac
        apply: 'uv sync --locked --directory "$DIR"'
  rustup-toolchain:
    inputs: [directory]
    steps:
      toolchain:
        inputs: {DIR: "\${directory}"}
        check: |
          cd "$DIR" || exit 3
          report=$(RUSTUP_AUTO_INSTALL=0 rustup show active-toolchain 2>&1) && exit 0
          case "$report" in
            *"specifies an uninstalled toolchain"*) exit 1 ;;
            *) exit 3 ;;
          esac
        apply: 'cd "$DIR" && rustup toolchain install'
  t3-project:
    inputs: [directory]
    steps:
      register:
        inputs: {DIR: "\${directory}"}
        check: |
          root=$(cd -- "$DIR" && pwd) || exit 3
          projects=$(curl -qfsS --config "$HOME/.config/t3/projects.curl" --request GET --noproxy '*' --max-time 10) || exit 3
          count=$(jq -er --arg root "$root" '
            .projects | select(type == "array" and all(.[];
              (.workspaceRoot | type == "string") and has("deletedAt")))
            | map(select(.deletedAt == null and .workspaceRoot == $root)) | length
          ' <<< "$projects") || exit 3
          case $count in 1) exit 0 ;; 0) exit 1 ;; *) exit 3 ;; esac
        apply: 't3 project add "$DIR"'
  development-project:
    inputs: [path, remote]
    use:
      source:
        recipe: git-checkout
        with: {path: "\${path}", remote: "\${remote}"}
    expose:
      source: source.directory
`;

const cliAndNotes = `  cli:
    recipe: development-project
    with: {path: "\${projects}/cli", remote: https://example.com/org/cli.git}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}
  notes-editor:
    recipe: t3-project
    with: {directory: /home/user/documents/notes}
`;

const direct = `use:
  api:
    recipe: development-project
    with: {path: "\${projects}/api", remote: https://example.com/org/api.git}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}}
${cliAndNotes}`;

const extracted = `recipes:
  python-workstation-project:
    inputs: [path, remote]
    use:
      project:
        recipe: development-project
        with: {path: "\${path}", remote: "\${remote}"}
        compose:
          env: {recipe: uv-environment, with: {directory: {ref: source}}}
          editor: {recipe: t3-project, with: {directory: {ref: source}}}
    expose: {source: project.source}
use:
  api:
    recipe: python-workstation-project
    with: {path: "\${projects}/api", remote: https://example.com/org/api.git}
${cliAndNotes}`;

async function placed(document: string) {
  const { read, write } = checkout();
  write('base', library);
  write('base', 'projects: /home/user/projects\n', 'variables.yaml');
  write('tag-dev', document);
  return (await read()).scripts;
}

/**
 * The work each step does, with names left out: what it runs, on which known values, and the
 * work that must succeed first. Two plans that differ only in grouping give the same list.
 */
function effective(scripts: ReadonlyMap<string, Script>) {
  const target = (step: Script) => ({ check: step.check, inputs: step.inputs });
  return [...scripts.values()]
    .map((step) => ({
      ...target(step),
      after: (step.prerequisites ?? []).map((name) => target(scripts.get(name)!)),
    }))
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

test('a use places its recipe as ordinary steps, and a reference passes a known path and a prerequisite', async () => {
  const scripts = await placed(direct);
  expect([...scripts.keys()].toSorted()).toEqual([
    'api.editor.register',
    'api.env.sync',
    'api.source.clone',
    'cli.source.clone',
    'cli.tools.toolchain',
    'notes-editor.register',
  ]);
  expect(scripts.get('api.source.clone')).toEqual({
    name: 'api.source.clone',
    state: 'present',
    inputs: { DIR: '/home/user/projects/api', REMOTE: 'https://example.com/org/api.git' },
    outputs: [],
    check: expect.stringContaining('handspike.cloning'),
    apply: expect.stringContaining('git clone -c handspike.cloning=true'),
    checkTimeoutSeconds: 30,
    changeTimeoutSeconds: 600,
  });
  // Both consumers wait for the checkout. Neither waits for the other.
  expect(scripts.get('api.env.sync')).toMatchObject({
    inputs: { DIR: '/home/user/projects/api' },
    prerequisites: ['api.source.clone'],
  });
  expect(scripts.get('api.editor.register')).toMatchObject({
    inputs: { DIR: '/home/user/projects/api' },
    prerequisites: ['api.source.clone'],
  });
  expect(scripts.get('cli.tools.toolchain')?.prerequisites).toEqual(['cli.source.clone']);
  // A plain path grants the editor no checkout and no prerequisite.
  expect(scripts.get('notes-editor.register')).not.toHaveProperty('prerequisites');
  expect(scripts.get('notes-editor.register')?.inputs).toEqual({
    DIR: '/home/user/documents/notes',
  });
  // Every step comes after what it requires.
  const order = [...scripts.keys()];
  for (const step of scripts.values()) {
    for (const required of step.prerequisites ?? []) {
      expect(order.indexOf(required)).toBeLessThan(order.indexOf(step.name));
    }
  }
});

test('extracting the API setup into a named recipe plans the same work, prerequisites and owners', async () => {
  const before = await placed(direct);
  const after = await placed(extracted);
  expect(effective(after)).toEqual(effective(before));
  const steps = effective(after);
  expect(steps.filter(({ check }) => check.includes('handspike.cloning'))).toHaveLength(2);
  expect(steps.filter(({ check }) => check.includes('uv sync '))).toEqual([
    expect.objectContaining({ inputs: { DIR: '/home/user/projects/api' } }),
  ]);
  expect(steps.filter(({ check }) => check.includes('rustup'))).toEqual([
    expect.objectContaining({ inputs: { DIR: '/home/user/projects/cli' } }),
  ]);
  expect(
    steps.filter(({ check }) => check.includes('projects.curl')).map(({ inputs }) => inputs.DIR),
  ).toEqual(['/home/user/documents/notes', '/home/user/projects/api']);
  // The extracted form only regroups. Its names show the new grouping.
  expect([...after.keys()].toSorted()).toEqual([
    'api.project.editor.register',
    'api.project.env.sync',
    'api.project.source.clone',
    'cli.source.clone',
    'cli.tools.toolchain',
    'notes-editor.register',
  ]);
});

test('a caller adds to one use of a named recipe without editing it', async () => {
  const scripts = await placed(
    `use:
  api:
    recipe: python-workstation-project
    with: {path: /srv/api, remote: https://example.com/org/api.git}
    compose:
      notes: {recipe: t3-project, with: {directory: {ref: source}}}
`.replace('use:\n', `${extracted.split('use:\n  api:')[0]}use:\n`),
  );
  expect(scripts.get('api.notes.register')).toMatchObject({
    inputs: { DIR: '/srv/api' },
    prerequisites: ['api.project.source.clone'],
  });
});

test('a step takes an output from another step of its recipe, discovered when it runs', async () => {
  const scripts = await placed(`recipes:
  marked:
    inputs: [file]
    steps:
      write:
        inputs: {FILE: "\${file}"}
        outputs: [path]
        check: 'printf %s "$FILE" > "$HANDSPIKE_OUTPUTS/path"; test -f "$FILE"'
        apply: 'touch "$FILE"'
      mode:
        inputs: {FILE: {step: write, output: path}}
        check: 'test -r "$FILE"'
        apply: 'chmod 0600 "$FILE"'
use:
  one: {recipe: marked, with: {file: /srv/one}}
`);
  expect(scripts.get('one.mode')?.inputs).toEqual({ FILE: { step: 'one.write', output: 'path' } });
  expect(scripts.get('one.mode')).not.toHaveProperty('prerequisites');
});

test('an output cannot name a target: a use takes only known text or a reference', async () => {
  await expect(
    placed(`use:
  api:
    recipe: git-checkout
    with: {path: {step: other, output: path}, remote: https://example.com/org/api.git}
`),
  ).rejects.toThrow(/recipes\.yaml.*use\.api\.with\.path/u);
});

test('null withdraws a use, and a narrower scope replaces a use as a unit', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('base', 'projects: /home/user/projects\n', 'variables.yaml');
  write('tag-dev', direct);
  write(
    'host-node-a',
    'use:\n  notes-editor: null\n  cli: {recipe: git-checkout, with: {path: /opt/cli, remote: https://example.com/fork.git}}\n',
  );
  const composed = await read();
  expect([...composed.scripts.keys()].toSorted()).toEqual([
    'api.editor.register',
    'api.env.sync',
    'api.source.clone',
    'cli.clone',
  ]);
  expect(composed.origins).toContainEqual({
    path: ['recipes', 'use', 'cli'],
    scopes: ['host-node-a'],
  });
});

test.each([
  [
    'a missing input',
    'use:\n  api: {recipe: git-checkout, with: {path: /srv/api}}\n',
    /use\.api\.with.*missing input remote of recipe git-checkout/u,
  ],
  [
    'an unknown input',
    'use:\n  api: {recipe: t3-project, with: {directory: /srv, dir: /srv}}\n',
    /use\.api\.with\.dir.*t3-project has no input dir/u,
  ],
  [
    'an input that is not text',
    'use:\n  api: {recipe: t3-project, with: {directory: 8080}}\n',
    /use\.api\.with\.directory/u,
  ],
  [
    'an unknown recipe',
    'use:\n  api: {recipe: checkout, with: {}}\n',
    /use\.api\.recipe.*unknown recipe checkout/u,
  ],
  [
    'an unknown field',
    'use:\n  api: {recipe: t3-project, with: {directory: /srv}, ensure: absent}\n',
    /use\.api.*unknown field ensure/u,
  ],
  [
    'a state other than present or absent',
    'use:\n  api: {recipe: t3-project, with: {directory: /srv}, state: gone}\n',
    /use\.api\.state: expected present or absent/u,
  ],
  [
    'an unknown reference',
    'use:\n  api:\n    recipe: development-project\n    with: {path: /srv/api, remote: https://example.com/api.git}\n    compose:\n      editor: {recipe: t3-project, with: {directory: {ref: checkout}}}\n',
    /use\.api\.compose\.editor\.with\.directory.*development-project exposes no checkout\. It exposes source/u,
  ],
  [
    'an unknown sibling',
    'use:\n  notes: {recipe: t3-project, with: {directory: {ref: api.source}}}\n',
    /use\.notes\.with\.directory.*unknown use api/u,
  ],
  [
    'an undeclared input in a recipe',
    `recipes:\n  broken:\n    inputs: [dir]\n    steps:\n      s: {inputs: {DIR: "\${path}"}, check: "exit 0", apply: "exit 0"}\n`,
    /recipes\.broken\.steps\.s\.inputs\.DIR.*unknown input path\. Declare it in recipes\.broken\.inputs/u,
  ],
  [
    'a plain path in place of an exposure',
    'recipes: {broken: {steps: {}, expose: {dir: /srv/lit}}}',
    /recipes\.broken\.expose\.dir.*expected <use>\.<name>, or \{value: <text>, requires: \[<step>\]\}/u,
  ],
  [
    'an exposed step the recipe lacks',
    `recipes:\n  broken:\n    inputs: [dir]\n    steps:\n      s: {inputs: {DIR: "\${dir}"}, check: "exit 0", apply: "exit 0"}\n    expose:\n      dir: {value: "\${dir}", requires: [clone]}\n`,
    /recipes\.broken\.expose\.dir\.requires.*clone is not a step of recipe broken/u,
  ],
  [
    'recursive use',
    'recipes:\n  a: {use: {inner: {recipe: b}}}\n  b: {use: {inner: {recipe: a}}}\n',
    /recipes\.a\.use\.inner\.use\.inner\.recipe|recursive use: a → b → a/u,
  ],
  [
    'a reference cycle between uses',
    'use:\n  one: {recipe: t3-project, with: {directory: {ref: two.directory}}}\n  two: {recipe: git-checkout, with: {path: {ref: one.directory}, remote: https://example.com/r.git}}\n',
    /reference cycle through one → two → one/u,
  ],
  [
    'a step dependency cycle',
    'recipes:\n  loop:\n    steps:\n      a: {inputs: {X: {step: b, output: x}}, outputs: [x], check: "exit 0", apply: "exit 0"}\n      b: {inputs: {X: {step: a, output: x}}, outputs: [x], check: "exit 0", apply: "exit 0"}\nuse:\n  l: {recipe: loop}\n',
    /recipes\.yaml: recipes\.loop\.a.*dependency cycle through recipes\.loop\.a → recipes\.loop\.b → recipes\.loop\.a/u,
  ],
  [
    'an addition that collides with a use of the recipe',
    'use:\n  api:\n    recipe: development-project\n    with: {path: /srv/api, remote: https://example.com/api.git}\n    compose:\n      source: {recipe: t3-project, with: {directory: /srv}}\n',
    /use\.api\.compose\.source.*source is also a use of recipe development-project\. Rename the addition/u,
  ],
])('refuses %s, naming where', async (_case, document, error) => {
  await expect(placed(document)).rejects.toThrow(error);
});

test('a placed step cannot share its name with a script step or a repeated step', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('tag-dev', 'use:\n  notes: {recipe: t3-project, with: {directory: /srv}}\n');
  write('base', 'notes.register: {check: "exit 0", apply: "exit 0"}\n', 'scripts.yaml');
  await expect(read()).rejects.toThrow(
    /recipes\.yaml: notes\.register.*notes\.register is also a step in scripts\.yaml/u,
  );
  write('base', '{}\n', 'scripts.yaml');
  write(
    'base',
    'notes:\n  steps:\n    register: {check: "exit 0", apply: "exit 0"}\n  entries:\n    editor: {}\n',
    'repeats.yaml',
  );
  write(
    'tag-dev',
    'use:\n  notes:\n    recipe: development-project\n    with: {path: /srv, remote: https://example.com/r.git}\n    compose:\n      editor: {recipe: t3-project, with: {directory: {ref: source}}}\n',
  );
  await expect(read()).rejects.toThrow(
    /recipes\.yaml: notes\.editor\.register.*also placed by repeats\.yaml/u,
  );
});

test.each(['mise', 'homebrew', 'xcode'])(
  'package setup cannot replace a recipe step named packages.%s',
  async (step) => {
    const { read, write } = checkout();
    write(
      'base',
      `recipes:
  tools:
    steps:
      ${step}: {check: 'test -f marker', apply: 'touch marker'}
use:
  packages: {recipe: tools}
`,
    );
    expect((await read()).scripts.has(`packages.${step}`)).toBe(true);
    write('base', 'items: [{manager: mise, name: node}]', 'packages.yaml');
    await expect(read()).rejects.toThrow(`packages.${step} conflicts with package setup`);
  },
);

test.each([
  ['an unused definition', ''],
  [
    'a binding no step consumes',
    'use: {old: {recipe: gone}, user: {recipe: noop, with: {dir: {ref: old.thing}}}}',
  ],
])(
  'an exposed value can require an absent step when nothing present waits for it (%s)',
  async (_, uses) => {
    await expect(
      placed(`recipes:
  gone:
    steps:
      s: {state: absent, check: "exit 1", down: "exit 0"}
    expose:
      thing: {value: /srv, requires: [s]}
  noop:
    inputs: [dir]
    steps:
      check: {check: "exit 0", apply: "exit 0"}
${uses}
`),
    ).resolves.toBeDefined();
  },
);

test('a present step cannot wait for an absent step, and the refusal names both and their scopes', async () => {
  await expect(
    placed(`recipes:
  gone:
    steps:
      s: {state: absent, check: "exit 1", down: "exit 0"}
    expose:
      thing: {value: /srv, requires: [s]}
use: {old: {recipe: gone}, user: {recipe: t3-project, with: {directory: {ref: old.thing}}}}
`),
  ).rejects.toThrow(
    'step user.register, placed by use.user in tag-dev at recipes.t3-project.steps.register, waits for step old.s, placed by use.old in tag-dev at recipes.gone.steps.s, which is absent. A target is removed only when nothing present still requires it: declare user.register absent too, so it is removed first, or keep old.s present',
  );
});

test('each placed step traces its uses, their scopes and the references it waits for', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('base', 'projects: /home/user/projects\n', 'variables.yaml');
  write('tag-dev', direct);
  const { placements } = await read();
  expect(placements.get('api.editor.register')).toEqual({
    uses: [
      {
        at: 'use.api',
        recipe: 'development-project',
        recipeScopes: ['base'],
        scopes: ['tag-dev'],
      },
      {
        at: 'use.api.compose.editor',
        recipe: 't3-project',
        recipeScopes: ['base'],
        scopes: ['tag-dev'],
      },
    ],
    at: 'recipes.t3-project.steps.register',
    requires: [
      {
        step: 'api.source.clone',
        through: [
          'recipes.git-checkout.expose.directory',
          'recipes.development-project.expose.source',
          'use.api.compose.editor.with.directory',
        ],
      },
    ],
  });
  expect(placements.get('api.source.clone')).toEqual({
    uses: [
      {
        at: 'use.api',
        recipe: 'development-project',
        recipeScopes: ['base'],
        scopes: ['tag-dev'],
      },
      {
        at: 'recipes.development-project.use.source',
        recipe: 'git-checkout',
        recipeScopes: ['base'],
        scopes: ['base'],
      },
    ],
    at: 'recipes.git-checkout.steps.clone',
    requires: [],
  });
  expect(placements.get('notes-editor.register')?.requires).toEqual([]);
  expect([...placements.keys()].toSorted()).toEqual([
    'api.editor.register',
    'api.env.sync',
    'api.source.clone',
    'cli.source.clone',
    'cli.tools.toolchain',
    'notes-editor.register',
  ]);
});

test('a nested addition traces through the named recipe that declares it', async () => {
  const { read, write } = checkout();
  write('base', library);
  write('base', 'projects: /home/user/projects\n', 'variables.yaml');
  write('tag-dev', extracted);
  const placement = (await read()).placements.get('api.project.editor.register');
  expect(placement?.uses.map(({ at, scopes }) => ({ at, scopes }))).toEqual([
    { at: 'use.api', scopes: ['tag-dev'] },
    { at: 'recipes.python-workstation-project.use.project', scopes: ['tag-dev'] },
    { at: 'recipes.python-workstation-project.use.project.compose.editor', scopes: ['tag-dev'] },
  ]);
  expect(placement?.requires).toEqual([
    {
      step: 'api.project.source.clone',
      through: [
        'recipes.git-checkout.expose.directory',
        'recipes.development-project.expose.source',
        'recipes.python-workstation-project.use.project.compose.editor.with.directory',
      ],
    },
  ]);
});

test('tags that agree on a use place the same steps in either order and name both scopes', async () => {
  const repo = makeScratchDirectory('recipes-tags');
  const files = {
    'base/recipes.yaml': library,
    'base/variables.yaml': 'projects: /home/user/projects\n',
    'tag-a/recipes.yaml': direct,
    'tag-b/recipes.yaml': direct,
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo, 'layers', path, '..'), { recursive: true });
    writeFileSync(join(repo, 'layers', path), text);
  }
  const host = (tags: string[]) => hostSchema.parse({ name: 'node-a', os: 'debian', tags });
  const one = await compose(repo, host(['a', 'b']));
  const other = await compose(repo, host(['b', 'a']));
  expect([...other.scripts]).toEqual([...one.scripts]);
  expect([...other.placements]).toEqual([...one.placements]);
  expect(one.placements.get('api.env.sync')?.uses[0]?.scopes).toEqual(['tag-a', 'tag-b']);
});

test('a standalone or repeated step has no placement', async () => {
  const { read, write } = checkout();
  write('base', 'solo: {check: "exit 0", apply: "exit 0"}\n', 'scripts.yaml');
  write(
    'base',
    'many:\n  steps:\n    s: {check: "exit 0", apply: "exit 0"}\n  entries:\n    one: {}\n',
    'repeats.yaml',
  );
  const composed = await read();
  expect([...composed.scripts.keys()].toSorted()).toEqual(['many.one.s', 'solo']);
  expect(composed.placements.size).toBe(0);
});
