import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planViewSchema } from '@handspike/api/requests.js';
import type { RunOperation } from '@handspike/api/run.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { scriptDigest, scriptThing } from '@handspike/engine/formulas/scripts.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { planDigest } from './digest.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode, planView } from './plan.js';

// The Hub expands named recipes before it plans, so a plan sends ordinary script operations
// whose targets are known text and whose requirements come from references.

const node = nodeIdentitySchema.parse('node-a');

// The fleet's own recipes. Handspike knows none of these names.
const recipes = `recipes:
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

const others = `  cli:
    recipe: development-project
    with: {path: /home/user/projects/cli, remote: https://example.com/org/cli.git}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}
  notes-editor:
    recipe: t3-project
    with: {directory: /home/user/documents/notes}
`;

const forms = {
  direct: `use:
  api:
    recipe: development-project
    with: {path: /home/user/projects/api, remote: https://example.com/org/api.git}
    compose:
      env: {recipe: uv-environment, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}}
${others}`,
  extracted: `recipes:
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
    with: {path: /home/user/projects/api, remote: https://example.com/org/api.git}
${others}`,
};

function fleet(document: string) {
  return writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\n',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': document,
  });
}

/** The script formulas an Agent at this version holds. */
const agentFormulas = [
  { name: 'scripts.step', version: 2 },
  { name: 'scripts.outputs', version: 1 },
  { name: 'scripts.move', version: 1 },
];
/** The script formulas an Agent from before moves holds. */
const olderAgentFormulas = agentFormulas.filter(({ name }) => name !== 'scripts.move');

/** One Hub's database, where each Node reports once, so plans of one state share a basis. */
function hub(formulas = agentFormulas) {
  const database = openDatabase(join(makeScratchDirectory('hub-recipes'), 'hub.db'));
  onTestFinished(() => database.close());
  const paired = new Set<string>();
  return (checkout: string, observed?: Record<string, unknown>, who = node) => {
    const reporter = nodeReporter(database, who);
    if (!paired.has(who)) {
      paired.add(who);
      pairForTest(database, who, at(0));
      reporter.report({ formulas });
    }
    if (observed) {
      reporter.report({ formulas, observed: observed as never });
    }
    return planNode({ checkout, database, now: () => at(5) }, who, 'operator');
  };
}

const outcome = (checkout: string, observed?: Record<string, unknown>, who = node) =>
  hub()(checkout, observed, who);

async function plan(checkout: string, observed?: Record<string, unknown>, who = node) {
  const planned = await outcome(checkout, observed, who);
  if (planned.kind !== 'planned') {
    throw new Error(`no plan: ${JSON.stringify(planned)}`);
  }
  return planned.plan;
}

type Step = { check: string; inputs: { DIR: string } & Record<string, unknown> };

// What an operation works on, without the name that groups it. Every step here takes a DIR.
function target(op: RunOperation) {
  const { check, inputs } = op.inputs as Step;
  return { DIR: inputs.DIR, check, inputs };
}

/** Each operation's target and the targets it waits for. */
function effective(run: readonly { operation: RunOperation }[]) {
  const byId = new Map(run.map(({ operation }) => [operation.id, operation]));
  return run
    .map(({ operation }) => ({
      ...target(operation),
      after: operation.requires.map((id) => target(byId.get(id)!)),
    }))
    .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

test('the direct and the extracted API setup plan the same operations and requirements', async () => {
  const direct = await plan(fleet(forms.direct));
  const extracted = await plan(fleet(forms.extracted));
  expect(effective(extracted.run)).toEqual(effective(direct.run));
  const steps = effective(direct.run);
  const clones = steps.filter(({ check }) => check.includes('handspike.cloning'));
  expect(clones.map(({ DIR, after }) => ({ DIR, after }))).toEqual([
    { DIR: '/home/user/projects/api', after: [] },
    { DIR: '/home/user/projects/cli', after: [] },
  ]);
  const [api, cli] = clones.map(({ after: _after, ...clone }) => clone);
  const consumers = steps.filter(({ check }) => !check.includes('handspike.cloning'));
  expect(consumers).toHaveLength(4);
  expect(consumers).toEqual(
    expect.arrayContaining([
      // uv only for the API, Rust only for the CLI, and the editor for the API and the notes only.
      // Neither API consumer waits for the other, and the notes wait for no checkout.
      expect.objectContaining({
        DIR: '/home/user/documents/notes',
        after: [],
        check: expect.stringContaining('projects.curl'),
      }),
      expect.objectContaining({
        DIR: '/home/user/projects/api',
        after: [api],
        check: expect.stringContaining('projects.curl'),
      }),
      expect.objectContaining({
        DIR: '/home/user/projects/api',
        after: [api],
        check: expect.stringContaining('uv sync'),
      }),
      expect.objectContaining({
        DIR: '/home/user/projects/cli',
        after: [cli],
        check: expect.stringContaining('rustup show'),
      }),
    ]),
  );
  // Every operation is an ordinary script operation. The Agent receives no recipe field.
  for (const { operation } of direct.run) {
    expect(operation.formula).toBe('scripts.step');
    expect(operation.inputs).not.toHaveProperty('prerequisites');
  }
  expect(direct.run.map(({ operation }) => operation.id).toSorted()).toEqual([
    'scripts.step:api.editor.register',
    'scripts.step:api.env.sync',
    'scripts.step:api.source.clone',
    'scripts.step:cli.source.clone',
    'scripts.step:cli.tools.toolchain',
    'scripts.step:notes-editor.register',
  ]);
});

test('a consumer that needs a change rechecks a settled checkout first, and waits for it', async () => {
  const checkout = fleet(forms.direct);
  const composed = await compose(
    checkout,
    hostSchema.parse({ name: 'node-a', os: 'debian', tags: ['dev'] }),
  );
  // Every step but the API environment is settled on the Node.
  const steps = [...composed.scripts.values()]
    .filter(({ name }) => name !== 'api.env.sync')
    .map(({ needsFacts: _facts, prerequisites: _after, ...step }) => ({
      digest: scriptDigest(step),
      status: 'settled',
      thing: scriptThing(step.name),
    }));
  const planned = await plan(checkout, {
    scripts: { data: { steps }, provider: 'scripts', status: 'captured', summary: '' },
  });
  expect(planned.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    ['scripts.step:api.source.clone', []],
    ['scripts.step:api.env.sync', ['scripts.step:api.source.clone']],
  ]);
  // The editor already holds the same path, and an environment change creates no need for it.
  expect(planned.changes.map(({ item }) => item)).toEqual(['api.source.clone', 'api.env.sync']);
});

// Scopes and the trace. A plan says which use and scope placed each recipe operation, and why it
// waits, and the digest binds only what the push carries.

const nodeB = nodeIdentitySchema.parse('node-b');
const hostFile = (name: string, tags: string) => `name: ${name}\nos: debian\ntags: [${tags}]\n`;

/** The plan's operations, by id, with the trace each carries. */
const traces = (planned: Awaited<ReturnType<typeof plan>>) =>
  Object.fromEntries(planView(planned).run.map(({ operation, trace }) => [operation.id, trace]));

/** What two plans of the same state can share: the view without when it was made, and the digest. */
const comparable = (planned: Awaited<ReturnType<typeof plan>>) => ({
  digest: planDigest(planned),
  view: { ...planView(planned), plannedAt: undefined },
});

test('two uses whose names read as the same number are both planned', async () => {
  const planned = await plan(
    fleet(`use:
  01: {recipe: t3-project, with: {directory: /srv/first}}
  '1': {recipe: t3-project, with: {directory: /srv/second}}
`),
  );
  expect(
    Object.fromEntries(
      planned.run.map(({ operation }) => [operation.id, target(operation).DIR] as const),
    ),
  ).toEqual({
    'scripts.step:01.register': '/srv/first',
    'scripts.step:1.register': '/srv/second',
  });
});

test('the plan traces each recipe operation to its uses and scopes, and shows why it waits', async () => {
  const planned = await plan(fleet(forms.direct));
  const view = planViewSchema.parse(planView(planned));
  const editor = view.run.find(
    ({ operation }) => operation.id === 'scripts.step:api.editor.register',
  );
  expect(editor?.trace).toEqual({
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
    uses: [
      { at: 'use.api', recipe: 'development-project', recipeScopes: ['base'], scopes: ['tag-dev'] },
      {
        at: 'use.api.compose.editor',
        recipe: 't3-project',
        recipeScopes: ['base'],
        scopes: ['tag-dev'],
      },
    ],
  });
  expect(traces(planned)['scripts.step:notes-editor.register']).toEqual({
    at: 'recipes.t3-project.steps.register',
    requires: [],
    uses: [
      { at: 'use.notes-editor', recipe: 't3-project', recipeScopes: ['base'], scopes: ['tag-dev'] },
    ],
  });
  const text = describePlan(view).join('\n');
  expect(text).toContain(
    '    placed by use.api in tag-dev (recipe development-project from base) › use.api.compose.editor in tag-dev (recipe t3-project from base), at recipes.t3-project.steps.register\n    waits for api.source.clone through recipes.git-checkout.expose.directory › recipes.development-project.expose.source › use.api.compose.editor.with.directory',
  );
  // The trace names places and scopes. Values, such as paths and remotes, and Bash stay out.
  const shown = JSON.stringify(view.run.map(({ trace }) => trace));
  for (const value of ['/home/user', 'example.com', 'git clone', 'uv sync']) {
    expect(shown).not.toContain(value);
  }
});

test('the extracted form traces each nested addition through the recipe that declares it', async () => {
  const planned = await plan(fleet(forms.extracted));
  const trace = traces(planned)['scripts.step:api.project.env.sync'];
  expect(trace?.uses.map(({ at: where, scopes }) => `${where} in ${scopes.join(', ')}`)).toEqual([
    'use.api in tag-dev',
    'recipes.python-workstation-project.use.project in tag-dev',
    'recipes.python-workstation-project.use.project.compose.env in tag-dev',
  ]);
  expect(trace?.requires).toEqual([
    {
      step: 'api.project.source.clone',
      through: [
        'recipes.git-checkout.expose.directory',
        'recipes.development-project.expose.source',
        'recipes.python-workstation-project.use.project.compose.env.with.directory',
      ],
    },
  ]);
});

/** Plans from one Hub's database. */
function planner() {
  const on = hub();
  return async (checkout: string, who = node) => {
    const planned = await on(checkout, undefined, who);
    if (planned.kind !== 'planned') {
      throw new Error(`no plan: ${JSON.stringify(planned)}`);
    }
    return planned.plan;
  };
}

test('the digest binds the operations, not the trace', async () => {
  const planOf = planner();
  const before = await planOf(fleet(forms.direct));
  // The same uses declared for the whole fleet push the same operations from a different scope.
  const moved = await planOf(
    writeCheckout({
      'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
      'layers/base/recipes.yaml': `${recipes}${forms.direct}`,
    }),
  );
  expect(planDigest(moved)).toBe(planDigest(before));
  expect(traces(moved)['scripts.step:api.env.sync']?.uses[0]?.scopes).toEqual(['base']);
  expect(traces(before)['scripts.step:api.env.sync']?.uses[0]?.scopes).toEqual(['tag-dev']);
  // A different target is a different push.
  const edited = await planOf(fleet(forms.direct.replace('projects/api', 'projects/api-2')));
  expect(planDigest(edited)).not.toBe(planDigest(before));
});

/** Two tags that each supply uses and agree on the notes, for a Node listing them in `tags`. */
const peers = (tags: string) =>
  writeCheckout({
    'fleet/hosts/node-a.yaml': hostFile('node-a', tags),
    'layers/base/recipes.yaml': recipes,
    // Each tag supplies its own uses, and both agree on the notes.
    'layers/tag-a/recipes.yaml': `${forms.direct.split('  cli:')[0]!}${others.slice(others.indexOf('  notes-editor:'))}`,
    'layers/tag-b/recipes.yaml': `use:\n${others}`,
  });

test('swapping the order of tags changes nothing in the plan', async () => {
  const planOf = planner();
  const ab = await planOf(peers('a, b'));
  const ba = await planOf(peers('b, a'));
  expect(comparable(ba)).toEqual(comparable(ab));
  expect(ab.run).toHaveLength(6);
  expect(traces(ab)['scripts.step:notes-editor.register']?.uses[0]?.scopes).toEqual([
    'tag-a',
    'tag-b',
  ]);
  expect(traces(ab)['scripts.step:cli.tools.toolchain']?.uses[0]?.scopes).toEqual(['tag-b']);
});

test('peers that disagree name both origins, and a Node override settles it', async () => {
  const files = {
    'fleet/hosts/node-a.yaml': hostFile('node-a', 'b, a'),
    'layers/base/recipes.yaml': recipes,
    // One tag adds the editor to the API and the other does not.
    'layers/tag-a/recipes.yaml': forms.direct.split('  cli:')[0]!,
    'layers/tag-b/recipes.yaml': forms.direct.split('  cli:')[0]!.replace(/ {6}editor:.*\n/u, ''),
  };
  const conflict = await outcome(writeCheckout(files));
  expect(conflict).toMatchObject({ kind: 'refused', refusal: { kind: 'planning-failed' } });
  expect(JSON.stringify(conflict)).toMatch(
    /recipes\.use\.api is invalid: conflicting declarations in tag-a, tag-b\. Set this value at Node scope/u,
  );
  // Two tags that define one recipe differently conflict the same way.
  const definitions = await outcome(
    writeCheckout({
      ...files,
      'layers/tag-a/recipes.yaml':
        'recipes:\n  t3-project: {steps: {register: {check: "exit 0", apply: "exit 0"}}}\n',
      'layers/tag-b/recipes.yaml':
        'recipes:\n  t3-project: {steps: {register: {check: "exit 1", apply: "exit 0"}}}\n',
    }),
  );
  expect(JSON.stringify(definitions)).toMatch(
    /recipes\.recipes\.t3-project.*conflicting declarations in tag-a, tag-b/u,
  );
  const settled = await plan(
    writeCheckout({
      ...files,
      'layers/host-node-a/recipes.yaml': files['layers/tag-b/recipes.yaml'],
    }),
  );
  expect(settled.run.map(({ operation }) => operation.id).toSorted()).toEqual([
    'scripts.step:api.env.sync',
    'scripts.step:api.source.clone',
  ]);
  expect(traces(settled)['scripts.step:api.env.sync']?.uses).toEqual([
    {
      at: 'use.api',
      recipe: 'development-project',
      recipeScopes: ['base'],
      scopes: ['host-node-a'],
    },
    {
      at: 'use.api.compose.env',
      recipe: 'uv-environment',
      recipeScopes: ['base'],
      scopes: ['host-node-a'],
    },
  ]);
});

test('an editor added on one Node creates no check on another', async () => {
  const files = {
    'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
    'fleet/hosts/node-b.yaml': hostFile('node-b', 'dev'),
    'layers/base/recipes.yaml': recipes,
    // node-a also registers the CLI with the editor. A use is replaced whole.
    'layers/host-node-a/recipes.yaml': `use:
  cli:
    recipe: development-project
    with: {path: /home/user/projects/cli, remote: https://example.com/org/cli.git}
    compose:
      tools: {recipe: rustup-toolchain, with: {directory: {ref: source}}}
      editor: {recipe: t3-project, with: {directory: {ref: source}}}
`,
    'layers/tag-dev/recipes.yaml': forms.direct,
  };
  const checkout = writeCheckout(files);
  const ids = (planned: Awaited<ReturnType<typeof plan>>) =>
    planned.run.map(({ operation }) => operation.id).toSorted();
  const a = await plan(checkout);
  const b = await plan(checkout, undefined, nodeB);
  expect(ids(a)).toContain('scripts.step:cli.editor.register');
  expect(traces(a)['scripts.step:cli.editor.register']?.uses[0]?.scopes).toEqual(['host-node-a']);
  expect(ids(b)).not.toContain('scripts.step:cli.editor.register');
  // node-b plans what it would without node-a's override.
  const { 'layers/host-node-a/recipes.yaml': _override, ...shared } = files;
  expect(ids(b)).toEqual(ids(await plan(writeCheckout(shared), undefined, nodeB)));
  expect(traces(b)['scripts.step:cli.tools.toolchain']?.uses[0]?.scopes).toEqual(['tag-dev']);
});

test.each([
  [
    'an output as a use target',
    'use:\n  api:\n    recipe: git-checkout\n    with: {path: {step: api.probe, output: path}, remote: https://example.com/r.git}\n',
    /use\.api\.with\.path: expected text or \{ref: <name>\}/u,
  ],
  [
    'an output as an exposed value',
    'recipes:\n  found:\n    steps:\n      probe: {outputs: [path], check: "exit 0", apply: "exit 0"}\n    expose:\n      directory: {step: probe, output: path}\nuse:\n  f: {recipe: found}\n',
    /recipes\.found\.expose\.directory: expected <use>\.<name>, or a map with value and requires/u,
  ],
  [
    'a variable that picks the reference',
    `use:\n  api:\n    recipe: development-project\n    with: {path: /srv/api, remote: https://example.com/r.git}\n    compose:\n      editor: {recipe: t3-project, with: {directory: {ref: "\${which}"}}}\n`,
    /use\.api\.compose\.editor\.with\.directory.*exposes no \$\{which\}/u,
  ],
  [
    'a variable that picks a prerequisite',
    `recipes:\n  found:\n    inputs: [step]\n    steps:\n      probe: {check: "exit 0", apply: "exit 0"}\n    expose:\n      directory: {value: /srv, requires: ["\${step}"]}\nuse:\n  f: {recipe: found, with: {step: probe}}\n`,
    /recipes\.found\.expose\.directory\.requires.*\$\{step\} is not a step of recipe found/u,
  ],
  [
    'an output from another use',
    'recipes:\n  reader:\n    steps:\n      read: {inputs: {DIR: {step: api.source.clone, output: path}}, check: "exit 0", apply: "exit 0"}\nuse:\n  r: {recipe: reader}\n',
    /recipes\.reader\.steps\.read\.inputs\.DIR.*api\.source\.clone is not a step of recipe reader/u,
  ],
])('refuses %s before any apply', async (_case, document, error) => {
  const refused = await outcome(
    writeCheckout({
      'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
      'layers/base/recipes.yaml': recipes,
      'layers/base/variables.yaml': 'which: source\n',
      'layers/tag-dev/recipes.yaml': document,
    }),
  );
  expect(refused).toMatchObject({ kind: 'refused', refusal: { kind: 'planning-failed' } });
  expect(JSON.stringify(refused)).toMatch(error);
});

test('standalone and repeated steps plan as before, with no trace', async () => {
  const plain = {
    'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
    'layers/base/repeats.yaml':
      'many:\n  inputs: [path]\n  steps:\n    s:\n      inputs: {DIR: {entry: path}}\n      check: "test -d $DIR"\n      apply: "mkdir -p $DIR"\n  entries:\n    one: {path: /srv/one}\n',
    'layers/base/scripts.yaml':
      'solo:\n  inputs: {DIR: /srv/solo}\n  check: "test -d $DIR"\n  apply: "mkdir -p $DIR"\n',
  };
  const alone = await plan(writeCheckout(plain));
  const mixed = await plan(
    writeCheckout({
      ...plain,
      'layers/base/recipes.yaml': recipes,
      'layers/tag-dev/recipes.yaml': forms.direct,
    }),
  );
  const kept = (planned: Awaited<ReturnType<typeof plan>>) =>
    planView(planned).run.filter(({ operation }) =>
      ['scripts.step:solo', 'scripts.step:many.one.s'].includes(operation.id),
    );
  expect(kept(alone)).toHaveLength(2);
  expect(kept(mixed)).toEqual(kept(alone));
  for (const each of kept(alone)) {
    expect(each).not.toHaveProperty('trace');
  }
  expect(
    alone.run.find(({ operation }) => operation.id === 'scripts.step:solo')?.operation.inputs,
  ).toEqual(
    mixed.run.find(({ operation }) => operation.id === 'scripts.step:solo')?.operation.inputs,
  );
});

test.each(['user', 'sudo'])(
  'the output read and removal explain different waits with a %s consumer',
  async (elevation) => {
    const checkout = writeCheckout({
      'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
      'layers/base/recipes.yaml': `recipes:
  cleanup:
    steps:
      folder: {state: absent, outputs: [path], check: "exit 1", down: "exit 0"}
      editor:
        state: absent
        elevation: ${elevation}
        inputs: {DIR: {step: folder, output: path}}
        check: "exit 1"
        down: "exit 0"
use:
  old: {recipe: cleanup}
`,
      'layers/base/scripts.yaml': `external:
  state: absent
  inputs: {DIR: {step: old.folder, output: path}}
  check: "exit 1"
  down: "exit 0"
`,
    });
    const view = planViewSchema.parse(planView(await plan(checkout)));
    const removal =
      elevation === 'sudo'
        ? view.held.find(({ id }) => id === 'scripts.step:old.folder')
        : view.run.find(({ operation }) => operation.id === 'scripts.step:old.folder');
    const read = view.run.find(({ operation }) => operation.id === 'scripts.outputs:old.folder');
    expect(read?.trace?.requires).toEqual([]);
    expect(removal?.trace?.requires).toEqual([
      { step: 'external', through: ['scripts.yaml: external.inputs.DIR'] },
      { step: 'old.editor', through: ['recipes.cleanup.steps.editor.inputs.DIR'] },
    ]);
    expect(describePlan(view)).toContain(
      '    waits for old.editor through recipes.cleanup.steps.editor.inputs.DIR',
    );
  },
);

test('an operation held back keeps the trace of its step', async () => {
  const planned = await plan(
    writeCheckout({
      'fleet/hosts/node-a.yaml': hostFile('node-a', 'dev'),
      'layers/base/recipes.yaml':
        'recipes:\n  service:\n    steps:\n      unit: {elevation: sudo, check: "exit 1", apply: "exit 0"}\n',
      'layers/tag-dev/recipes.yaml': 'use:\n  web: {recipe: service}\n',
    }),
  );
  const view = planViewSchema.parse(planView(planned));
  expect(view.run).toEqual([]);
  expect(view.held).toEqual([
    expect.objectContaining({
      id: 'scripts.step:web.unit',
      trace: {
        at: 'recipes.service.steps.unit',
        requires: [],
        uses: [{ at: 'use.web', recipe: 'service', recipeScopes: ['base'], scopes: ['tag-dev'] }],
      },
    }),
  ]);
  expect(describePlan(view)).toContain(
    '    placed by use.web in tag-dev (recipe service from base), at recipes.service.steps.unit',
  );
});

// Extracting a combination into a named recipe renames its steps. The Node keeps each check under
// its new name, with how it last fared, and nothing runs again.

/** The scripts capture of a Node on which every step `checkout` declares has settled. */
async function settledOn(checkout: string) {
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
  return { scripts: { data: { steps }, provider: 'scripts', status: 'captured', summary: '' } };
}

/** The id of a move of the kept check of `from` to `to`. */
const id = ([from, to]: string[]) => `scripts.move:${JSON.stringify([from, to])}`;

test('extracting the API setup into a named recipe moves its checks and runs nothing', async () => {
  const before = await settledOn(fleet(forms.direct));
  const planned = await plan(fleet(forms.extracted), before);
  const moves = [
    ['api.source.clone', 'api.project.source.clone'],
    ['api.env.sync', 'api.project.env.sync'],
    ['api.editor.register', 'api.project.editor.register'],
  ];
  expect(planned.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    [id(moves[0]!), []],
    [id(moves[1]!), [id(moves[0]!)]],
    [id(moves[2]!), [id(moves[0]!)]],
  ]);
  // Each move is routine: it needs no sudo and no operator, so it also reaches a Node that was away.
  expect(planned.run.every(({ operation }) => !operation.attended)).toBe(true);
  expect(planned.held).toEqual([]);
  const text = describePlan(planViewSchema.parse(planView(planned))).join('\n');
  for (const [from, to] of moves) {
    expect(text).toContain(`  move scripts ${to}: move the kept check of ${from} to ${to}`);
  }
  // The move shows the uses that now place the step.
  expect(traces(planned)[id(moves[1]!)]?.uses.map(({ at: where }) => where)).toEqual([
    'use.api',
    'recipes.python-workstation-project.use.project',
    'recipes.python-workstation-project.use.project.compose.env',
  ]);
  // Moving back is a move too.
  const back = await plan(fleet(forms.direct), await settledOn(fleet(forms.extracted)));
  expect(back.run.map(({ operation }) => operation.id).toSorted()).toEqual(
    moves.map(([from, to]) => id([to!, from!])).toSorted(),
  );
});

test('an Agent from before moves is planned the retirement and a check-first install', async () => {
  const before = await settledOn(fleet(forms.direct));
  const older = await hub(olderAgentFormulas)(fleet(forms.extracted), before);
  if (older.kind !== 'planned') {
    throw new Error(JSON.stringify(older));
  }
  expect(older.plan.run.map(({ operation }) => operation.id).toSorted()).toEqual([
    'scripts.step:api.editor.register',
    'scripts.step:api.env.sync',
    'scripts.step:api.project.editor.register',
    'scripts.step:api.project.env.sync',
    'scripts.step:api.project.source.clone',
    'scripts.step:api.source.clone',
  ]);
  expect(older.plan.run.every(({ operation }) => operation.formula === 'scripts.step')).toBe(true);
  expect(older.plan.held).toEqual([]);
});

test('a target that changes along with the grouping is retired and checked again, not moved', async () => {
  const before = await settledOn(fleet(forms.direct));
  const planned = await plan(
    fleet(forms.extracted.replace('projects/api', 'projects/api-2')),
    before,
  );
  expect(planned.run.some(({ operation }) => operation.formula === 'scripts.move')).toBe(false);
  expect(planned.changes.map(({ action, item }) => `${action} ${item}`).toSorted()).toEqual([
    'install api.project.editor.register',
    'install api.project.env.sync',
    'install api.project.source.clone',
    'remove api.editor.register',
    'remove api.env.sync',
    'remove api.source.clone',
  ]);
});
