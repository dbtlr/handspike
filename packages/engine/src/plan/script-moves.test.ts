import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { hostSchema } from '../fleet/schema.js';
import { scriptDigest, scriptMove } from '../formulas/scripts.js';
import { compose } from '../layers/compose.js';
import { plan } from './index.js';
import { planRun } from './run.js';
import { scriptsPlanner } from './scripts.js';
import type { Observations } from './types.js';

// A step that keeps its declaration under a new name, as when a fleet regroups recipe uses, is
// moved: the Agent carries its kept check over to the new name, and nothing runs on the Node.

type Steps = Record<string, object>;
type Status = 'settled' | 'drifted';

async function composed(steps: Steps) {
  const repo = makeScratchDirectory('script-moves');
  mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
  writeFileSync(join(repo, 'layers', 'base', 'scripts.yaml'), JSON.stringify(steps));
  return compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian' }));
}

/** What the Agent reports once every step of `steps` has run, each with the given status. */
async function settled(steps: Steps, status: Record<string, Status> = {}): Promise<Observations> {
  const before = await composed(steps);
  const rows = [...before.scripts.values()].map(({ needsFacts: _facts, ...step }) => ({
    digest: scriptDigest(step),
    status: status[step.name] ?? 'settled',
    thing: `scripts.step:${step.name}`,
  }));
  return new Map([
    ['scripts', { provider: 'scripts', status: 'captured', summary: '', data: { steps: rows } }],
  ]);
}

const holdsMoves = (formula: { name: string; version: number }) =>
  formula.name === scriptMove.name && formula.version === scriptMove.version;
const holdsNoMoves = () => false;

async function planned(
  steps: Steps,
  observations: Observations,
  holds: (formula: { name: string; version: number }) => boolean = holdsMoves,
) {
  const after = await composed(steps);
  const changes = await scriptsPlanner.plan(
    after,
    observations,
    '/home/user',
    undefined,
    undefined,
    holds,
  );
  return { changes, run: planRun(changes) };
}

const checkout = (dir: string) => ({
  outputs: ['path'],
  inputs: { DIR: dir },
  check: 'test -d "$DIR" && printf %s "$DIR" > "$HANDSPIKE_OUTPUTS/path"',
  apply: 'mkdir -p "$DIR"',
});
const consumer = (producer: string) => ({
  inputs: { SOURCE: { step: producer, output: 'path' } },
  check: 'test -f "$SOURCE/.env"',
  apply: 'touch "$SOURCE/.env"',
});

const inline = {
  'api.source.clone': checkout('/home/user/projects/api'),
  'api.env.sync': consumer('api.source.clone'),
};
const extracted = {
  'api.project.source.clone': checkout('/home/user/projects/api'),
  'api.project.env.sync': consumer('api.project.source.clone'),
};

const rows = (changes: Awaited<ReturnType<typeof planned>>['changes']) =>
  changes.map(({ action, item, op }) => [action, item, op?.id]);

test('regrouped settled steps are moved, with the consumer moved after its producer', async () => {
  const { changes, run } = await planned(extracted, await settled(inline));
  expect(rows(changes)).toEqual([
    [
      'move',
      'api.project.source.clone',
      'scripts.move:["api.source.clone","api.project.source.clone"]',
    ],
    ['move', 'api.project.env.sync', 'scripts.move:["api.env.sync","api.project.env.sync"]'],
  ]);
  expect(changes.map(({ detail }) => detail)).toEqual([
    'move the kept check of api.source.clone to api.project.source.clone',
    'move the kept check of api.env.sync to api.project.env.sync',
  ]);
  expect(run.map(({ id, requires }) => [id, requires])).toEqual([
    ['scripts.move:["api.source.clone","api.project.source.clone"]', []],
    [
      'scripts.move:["api.env.sync","api.project.env.sync"]',
      ['scripts.move:["api.source.clone","api.project.source.clone"]'],
    ],
  ]);
  // The move carries the step as it is now declared, and what the Agent must hold to move.
  const old = await composed(inline);
  const { needsFacts: _facts, ...clone } = old.scripts.get('api.source.clone')!;
  expect(run[0]?.inputs).toMatchObject({
    from: { name: 'api.source.clone', digest: scriptDigest(clone) },
    step: { name: 'api.project.source.clone', inputs: { DIR: '/home/user/projects/api' } },
  });
});

test('an Agent that cannot move checks gets the retirement and a check-first install', async () => {
  const { changes } = await planned(extracted, await settled(inline), holdsNoMoves);
  expect(rows(changes)).toEqual([
    ['remove', 'api.source.clone', 'scripts.step:api.source.clone'],
    ['remove', 'api.env.sync', 'scripts.step:api.env.sync'],
    ['install', 'api.project.source.clone', 'scripts.step:api.project.source.clone'],
    ['install', 'api.project.env.sync', 'scripts.step:api.project.env.sync'],
  ]);
});

test('a changed target under a new name is not a move', async () => {
  const changed = {
    ...extracted,
    'api.project.source.clone': checkout('/home/user/projects/api-2'),
  };
  const { changes } = await planned(changed, await settled(inline));
  // The checkout is a different target. Its consumer now takes a different producer's output,
  // so it is not the same step either.
  expect(rows(changes)).toEqual([
    ['remove', 'api.source.clone', 'scripts.step:api.source.clone'],
    ['remove', 'api.env.sync', 'scripts.step:api.env.sync'],
    ['install', 'api.project.source.clone', 'scripts.step:api.project.source.clone'],
    ['install', 'api.project.env.sync', 'scripts.step:api.project.env.sync'],
  ]);
});

test('a consumer that reads another producer after the rename is not moved', async () => {
  const other = {
    'api.project.source.clone': checkout('/home/user/projects/api'),
    'api.project.other.clone': checkout('/home/user/projects/other'),
    'api.project.env.sync': consumer('api.project.other.clone'),
  };
  const { changes } = await planned(other, await settled(inline));
  expect(rows(changes)).toEqual([
    [
      'move',
      'api.project.source.clone',
      'scripts.move:["api.source.clone","api.project.source.clone"]',
    ],
    ['remove', 'api.env.sync', 'scripts.step:api.env.sync'],
    ['install', 'api.project.other.clone', 'scripts.step:api.project.other.clone'],
    ['install', 'api.project.env.sync', 'scripts.step:api.project.env.sync'],
  ]);
});

test('two equal steps renamed at once are ambiguous, so neither is moved', async () => {
  const marker = { check: 'test -f "$HOME/.mark"', apply: 'touch "$HOME/.mark"' };
  const { changes } = await planned(
    { 'b.mark': marker, 'b.again': marker },
    await settled({ 'a.mark': marker, 'a.again': marker }),
  );
  expect(changes.map(({ action }) => action).toSorted()).toEqual([
    'install',
    'install',
    'remove',
    'remove',
  ]);
  // One old name that two new steps could take is ambiguous too.
  const one = await planned(
    { 'b.mark': marker, 'b.again': marker },
    await settled({ 'a.mark': marker }),
  );
  expect(one.changes.map(({ action }) => action).toSorted()).toEqual([
    'install',
    'install',
    'remove',
  ]);
});

test('a drifted step is moved, then repaired under its new name', async () => {
  const { run } = await planned(extracted, await settled(inline, { 'api.env.sync': 'drifted' }));
  expect(run.map(({ id, requires }) => [id, requires])).toEqual([
    ['scripts.move:["api.source.clone","api.project.source.clone"]', []],
    [
      'scripts.move:["api.env.sync","api.project.env.sync"]',
      ['scripts.move:["api.source.clone","api.project.source.clone"]'],
    ],
    [
      'scripts.step:api.project.source.clone',
      ['scripts.move:["api.source.clone","api.project.source.clone"]'],
    ],
    [
      'scripts.step:api.project.env.sync',
      [
        'scripts.step:api.project.source.clone',
        'scripts.move:["api.env.sync","api.project.env.sync"]',
      ],
    ],
  ]);
});

test('an unchanged name is never moved, and a settled Node needs nothing', async () => {
  const { changes } = await planned(inline, await settled(inline));
  expect(changes).toEqual([]);
});

// Files, links, keys, packages and jobs are named on the Node by their target, never by the use
// that places them, so a regrouping leaves their operations as they were.
const natives = `recipes:
  checkout:
    inputs: [path]
    steps:
      clone:
        inputs: {DIR: "\${path}"}
        check: 'test -d "$DIR/.git"'
        apply: 'git init -- "$DIR"'
    expose:
      directory: {value: "~/\${path}", requires: [clone]}
  app-config:
    inputs: [directory]
    files:
      "\${directory}/app.toml": {content: "name = 1\\n"}
      "~/.config/app/current": {link: "\${directory}"}
    keys:
      editor:
        path: "\${directory}/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: [lint]
    packages:
      node: {manager: mise, name: node, version: "22"}
    jobs:
      sync-app:
        command: /usr/bin/true
        log: "~/logs/sync.log"
        schedule: {everyMinutes: 30}
`;
const nativeForms = {
  direct: `use:
  api:
    recipe: checkout
    with: {path: projects/api}
    compose:
      config: {recipe: app-config, with: {directory: {ref: directory}}}
`,
  extracted: `recipes:
  configured-project:
    inputs: [path]
    use:
      project:
        recipe: checkout
        with: {path: "\${path}"}
        compose:
          config: {recipe: app-config, with: {directory: {ref: directory}}}
    expose: {directory: project.directory}
use:
  api:
    recipe: configured-project
    with: {path: projects/api}
`,
};

test('regrouping leaves file, link, key, package and job operations as they were', async () => {
  const nativeOperations = async (form: string) => {
    const repo = makeScratchDirectory('script-moves-natives');
    mkdirSync(join(repo, 'layers', 'base'), { recursive: true });
    mkdirSync(join(repo, 'layers', 'host-node-a'), { recursive: true });
    writeFileSync(join(repo, 'layers', 'base', 'recipes.yaml'), natives);
    writeFileSync(join(repo, 'layers', 'host-node-a', 'recipes.yaml'), form);
    const placed = await compose(repo, hostSchema.parse({ name: 'node-a', os: 'debian' }));
    const changes = await plan(placed, new Map(), undefined, '/home/user');
    return changes
      .filter(({ provider }) => provider !== 'scripts')
      .map(({ action, op }) => ({
        action,
        id: op?.id,
        inputs: op?.inputs,
        // Each waits for the checkout, by whatever name the grouping gives it.
        waitsFor: op?.requires.map((id) => (id.startsWith('scripts.step:') ? 'clone' : id)),
      }));
  };
  const direct = await nativeOperations(nativeForms.direct);
  expect(direct.map(({ id }) => id)).toEqual(
    expect.arrayContaining([
      'files.file:~/projects/api/app.toml',
      'files.link:~/.config/app/current',
      'packages.item:mise:node',
      'jobs.schedule:sync-app',
    ]),
  );
  expect(direct.some(({ id }) => id?.startsWith('settings.key:'))).toBe(true);
  expect(await nativeOperations(nativeForms.extracted)).toEqual(direct);
});
