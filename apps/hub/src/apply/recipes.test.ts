import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { RunOperation } from '@handspike/api/run.js';
import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { scriptDigest, scriptThing } from '@handspike/engine/formulas/scripts.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { at, nodeReporter, writeCheckout } from './fixture.js';
import { planNode } from './plan.js';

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

async function plan(checkout: string, observed?: Record<string, unknown>) {
  const database = openDatabase(join(makeScratchDirectory('hub-recipes'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, node, at(0));
  const formulas = [{ name: 'scripts.step', version: 2 }];
  const reporter = nodeReporter(database, node);
  reporter.report({ formulas });
  if (observed) {
    reporter.report({ formulas, observed: observed as never });
  }
  const planned = await planNode({ checkout, database, now: () => at(5) }, node, 'operator');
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
