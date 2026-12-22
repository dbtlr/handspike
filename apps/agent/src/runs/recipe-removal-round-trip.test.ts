import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { writeCheckout } from '@handspike/hub/src/apply/fixture.js';
import { planNode } from '@handspike/hub/src/apply/plan.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { node, startRoundTrip, stopRoundTrip, until } from './round-trip-fixture.js';

// Removal through recipes between the real Hub and the real Agent, on real folders. Only the
// declaration that manages a target removes it, consumers first, and only while nothing present
// still waits for it. Withdrawal stops monitoring and leaves everything in place.

// The fleet's own recipes. The checkout refuses to go while it holds `.dirty`, the stand-in for
// local work, and the environment's down fails while `~/lock-environment` exists. Every apply
// appends to `~/applied` and every down to `~/removed`.
const recipes = `recipes:
  checkout:
    inputs: [path]
    steps:
      clone:
        inputs: {DIR: "\${path}"}
        outputs: [location]
        check: |
          test -d "$HOME/$DIR" || exit 1
          printf '%s' "$HOME/$DIR" > "$HANDSPIKE_OUTPUTS/location" || exit 3
          test ! -e "$HOME/$DIR/.outdated" || exit 2
        apply: |
          mkdir -p "$HOME/$DIR" && rm -f "$HOME/$DIR/.outdated" && echo "clone $DIR" >> "$HOME/applied"
        down: |
          test ! -e "$HOME/$DIR/.dirty" || exit 1
          rm -r -- "$HOME/$DIR" && echo "clone $DIR" >> "$HOME/removed"
      hooks:
        inputs: {WHERE: {step: clone, output: location}}
        check: 'test -f "$WHERE/.hooks"'
        apply: 'touch "$WHERE/.hooks" && echo "hooks $WHERE" >> "$HOME/applied"'
        down: 'rm "$WHERE/.hooks" && echo "hooks" >> "$HOME/removed"'
    expose:
      directory: {value: "\${path}", requires: [clone]}
  environment:
    inputs: [directory]
    steps:
      sync:
        inputs: {DIR: "\${directory}"}
        check: 'test -f "$HOME/$DIR/.venv"'
        apply: 'touch "$HOME/$DIR/.venv" && echo "sync $DIR" >> "$HOME/applied"'
        down: |
          test ! -e "$HOME/lock-environment" || exit 1
          rm "$HOME/$DIR/.venv" && echo "sync $DIR" >> "$HOME/removed"
  editor:
    inputs: [directory]
    steps:
      register:
        inputs: {DIR: "\${directory}"}
        check: 'grep -Fxq -- "$DIR" "$HOME/editor-projects"'
        apply: 'echo "$DIR" >> "$HOME/editor-projects" && echo "register $DIR" >> "$HOME/applied"'
        down: |
          grep -Fxv -- "$DIR" "$HOME/editor-projects" > "$HOME/editor-projects.next"
          mv "$HOME/editor-projects.next" "$HOME/editor-projects" && echo "register $DIR" >> "$HOME/removed"
`;

type Parts = { use?: string; env?: string; editor?: string | null };

/** The `api` use, with a `state` on the use or an addition, or without its editor. */
const api = ({ use = '', env = '', editor = '' }: Parts = {}) => `use:
  api:
    recipe: checkout
    with: {path: projects/api}
    compose:
      env: {recipe: environment, with: {directory: {ref: directory}}${env}}
${editor === null ? '' : `      editor: {recipe: editor, with: {directory: {ref: directory}}${editor}}\n`}${use}`;

async function started() {
  const fleet = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ntags: [dev]\ngrants: [apply]',
    'layers/base/recipes.yaml': recipes,
    'layers/tag-dev/recipes.yaml': api(),
  });
  const trip = await startRoundTrip(makeScratchDirectory('agent-recipe-removal'), {
    drift: true,
    fleet,
  });
  onTestFinished(async () => stopRoundTrip(trip));
  const home = trip.agent.home;
  const cli = () => trip.hub.cli();
  const plan = async () => {
    const answer = await cli().plan();
    if (answer.outcome !== 'planned') {
      throw new Error(JSON.stringify(answer.refusal));
    }
    return answer;
  };
  const apply = async () => {
    const preview = await plan();
    const answer = await cli().apply(preview.digest);
    if (answer.outcome !== 'pushed') {
      throw new Error(JSON.stringify(answer));
    }
    await until(() => trip.hub.record(answer.run).endedAt !== undefined, 'the Hub records the run');
    await trip.agent.queue.idle();
    await trip.agent.loop.idle();
    return trip.hub.record(answer.run).operations.map(({ id, status }) => [id, status] as const);
  };
  const lines = (file: string) =>
    existsSync(join(home, file)) ? readFileSync(join(home, file), 'utf8').trim().split('\n') : [];
  const kept = () => (trip.agent.kept?.all() ?? []).map(({ thing }) => thing).toSorted();
  // A Node-scope declaration of the use replaces the dev tag's.
  const atNode = (text: string) => {
    mkdirSync(join(fleet, 'layers/host-node-a'), { recursive: true });
    writeFileSync(join(fleet, 'layers/host-node-a/recipes.yaml'), text);
  };
  const write = (path: string, text = '') => writeFileSync(join(home, path), text);
  expect((await apply()).every(([, status]) => status === 'completed')).toBe(true);
  expect(lines('applied')).toEqual([
    'clone projects/api',
    `hooks ${home}/projects/api`,
    'sync projects/api',
    'register projects/api',
  ]);
  const refusal = async () => {
    const planned = await planNode(
      { checkout: fleet, database: trip.hub.database, now: () => new Date().toISOString() },
      node,
      'operator',
    );
    return JSON.stringify(planned);
  };
  return { apply, atNode, cli, home, kept, lines, plan, refusal, write };
}

const clone = 'scripts.step:api.clone';
const hooks = 'scripts.step:api.hooks';
const env = 'scripts.step:api.env.sync';
const editor = 'scripts.step:api.editor.register';

test('removing only the editor registration leaves the checkout and the environment', async () => {
  const { apply, atNode, home, kept, lines, plan } = await started();
  atNode(api({ editor: ', state: absent' }));
  expect((await plan()).plan.run.map(({ operation }) => operation.id)).toEqual([clone, editor]);
  expect(await apply()).toEqual([
    [clone, 'completed'],
    [editor, 'completed'],
  ]);
  expect(lines('removed')).toEqual(['register projects/api']);
  expect(lines('editor-projects')).toEqual(['']);
  expect(existsSync(join(home, 'projects/api/.venv'))).toBe(true);
  expect(existsSync(join(home, 'projects/api/.hooks'))).toBe(true);
  // The removal retired the editor's check. The others are still monitored.
  expect(kept()).toEqual([clone, env, hooks].toSorted());
  // An explicit absence is checked again by each apply, and finds nothing more to do.
  expect((await plan()).plan.run.map(({ operation }) => operation.id)).toEqual([clone, editor]);
  expect(await apply()).toEqual([
    [clone, 'completed'],
    [editor, 'completed'],
  ]);
  expect(lines('removed')).toEqual(['register projects/api']);
});

test('withdrawing the editor stops monitoring it and leaves the registration in place', async () => {
  const { apply, atNode, kept, lines, plan } = await started();
  atNode(api({ editor: null }));
  const planned = await plan();
  expect(describePlan(planned.plan).join('\n')).toContain('stop monitoring api.editor.register');
  await apply();
  expect(lines('removed')).toEqual([]);
  expect(lines('editor-projects')).toEqual(['projects/api']);
  expect(kept()).toEqual([clone, env, hooks].toSorted());
});

test('removing the checkout while the environment and editor are present is refused before anything runs', async () => {
  const { atNode, cli, home, lines, refusal } = await started();
  atNode(`recipes:
  checkout-gone:
    inputs: [path]
    steps:
      clone:
        state: absent
        inputs: {DIR: "\${path}"}
        check: 'test -d "$HOME/$DIR"'
        down: 'rm -r -- "$HOME/$DIR"'
    expose:
      directory: {value: "\${path}", requires: [clone]}
use:
  api:
    recipe: checkout-gone
    with: {path: projects/api}
    compose:
      env: {recipe: environment, with: {directory: {ref: directory}}}
      editor: {recipe: editor, with: {directory: {ref: directory}}}
`);
  // The Node's CLI hears only that planning failed. The operator's plan on the Hub names why.
  expect(await cli().plan()).toMatchObject({
    outcome: 'refused',
    refusal: { kind: 'planning-failed' },
  });
  const reason = await refusal();
  expect(reason).toContain(
    'step api.env.sync, placed by use.api.compose.env in host-node-a at recipes.environment.steps.sync, waits for step api.clone, placed by use.api in host-node-a at recipes.checkout-gone.steps.clone, which is absent',
  );
  expect(reason).toContain(
    'step api.editor.register, placed by use.api.compose.editor in host-node-a',
  );
  expect(lines('removed')).toEqual([]);
  expect(existsSync(join(home, 'projects/api/.venv'))).toBe(true);
});

test('a failed consumer cleanup keeps the checkout, and a later apply finishes the removal', async () => {
  const { apply, atNode, home, kept, lines, plan, write } = await started();
  write('lock-environment');
  atNode(api({ use: '    state: absent\n' }));
  const planned = await plan();
  expect(planned.plan.run.map(({ operation }) => [operation.id, operation.requires])).toEqual([
    ['scripts.outputs:api.clone', []],
    [hooks, ['scripts.outputs:api.clone']],
    [env, ['scripts.outputs:api.clone']],
    [editor, ['scripts.outputs:api.clone']],
    [clone, [hooks, env, editor]],
  ]);
  expect(await apply()).toEqual([
    ['scripts.outputs:api.clone', 'completed'],
    [hooks, 'completed'],
    [env, 'failed'],
    [editor, 'completed'],
    [clone, 'skipped'],
  ]);
  expect(lines('removed')).toEqual(['hooks', 'register projects/api']);
  expect(existsSync(join(home, 'projects/api/.venv'))).toBe(true);
  rmSync(join(home, 'lock-environment'));
  const second = await apply();
  expect(second.filter(([, status]) => status !== 'completed')).toEqual([]);
  expect(lines('removed')).toEqual([
    'hooks',
    'register projects/api',
    'sync projects/api',
    'clone projects/api',
  ]);
  expect(existsSync(join(home, 'projects/api'))).toBe(false);
  expect(kept()).toEqual([]);
});

test('local work in the checkout stops its own removal after every consumer is gone', async () => {
  const { apply, atNode, home, lines, write } = await started();
  write('projects/api/.dirty');
  atNode(api({ use: '    state: absent\n' }));
  expect((await apply()).at(-1)).toEqual([clone, 'failed']);
  expect(lines('removed')).toEqual(['hooks', 'sync projects/api', 'register projects/api']);
  expect(existsSync(join(home, 'projects/api/.dirty'))).toBe(true);
});

test.each([
  ['settled', 0],
  ['outdated', 2],
])(
  'a %s producer, whose check exits %i under absence, gives its outputs to its consumer’s down',
  async (_, code) => {
    const { apply, atNode, home, lines, write } = await started();
    if (code === 2) {
      write('projects/api/.outdated');
    }
    atNode(api({ use: '    state: absent\n' }));
    const run = await apply();
    expect(run.filter(([, status]) => status !== 'completed')).toEqual([]);
    // The hooks down found its file through the output the read kept.
    expect(lines('removed')).toEqual([
      'hooks',
      'sync projects/api',
      'register projects/api',
      'clone projects/api',
    ]);
    expect(existsSync(join(home, 'projects/api'))).toBe(false);
  },
);
