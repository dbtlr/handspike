import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import { hostSchema } from '../fleet/schema.js';
import { scriptDigest, scriptThing } from '../formulas/scripts.js';
import { compose } from '../layers/compose.js';
import type { Composed } from '../layers/compose.js';
import { plan } from './index.js';
import { planRun } from './run.js';
import type { Change } from './types.js';

// A file, link or setting a recipe places waits for the steps its references require through the
// ordinary run: each operation requires the step operations it waits for, across planners.

const recipes = `recipes:
  git-checkout:
    inputs: [path, remote]
    steps:
      clone:
        inputs: {DIR: "\${path}", REMOTE: "\${remote}"}
        check: 'test -d "$DIR/.git"'
        apply: 'git clone -- "$REMOTE" "$DIR"'
    expose:
      directory: {value: "~/\${path}", requires: [clone]}
  app-config:
    inputs: [directory]
    files:
      "\${directory}/app.toml": {content: "name = 1\\n"}
      "~/.config/app/current": {link: "\${directory}"}
      "~/.config/app/flag": {content: "on\\n"}
      "\${directory}/old.conf": {state: absent}
    keys:
      editor:
        path: "\${directory}/settings.json"
        format: json
        key: [extensions]
        hold: contain
        value: [lint]
use:
  api:
    recipe: git-checkout
    with: {path: projects/api, remote: https://example.com/org/api.git}
    compose:
      config: {recipe: app-config, with: {directory: {ref: directory}}}
`;

const home = '/home/user';
const clone = scriptThing('api.clone');

async function fleet(extra: Record<string, string> = {}) {
  const dir = makeScratchDirectory('plan-recipe-natives');
  for (const [path, text] of Object.entries({ 'layers/base/recipes.yaml': recipes, ...extra })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return compose(dir, hostSchema.parse({ name: 'node-a', os: 'debian' }));
}

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

/** The Node with nothing of the recipe on it, and the clone settled or not. */
function observed(composed: Composed, { cloned = false, files = [] as unknown[] } = {}) {
  const steps = cloned
    ? [...composed.scripts.values()].map(({ needsFacts: _f, prerequisites: _p, ...step }) => ({
        digest: scriptDigest(step),
        status: 'settled',
        thing: scriptThing(step.name),
      }))
    : [];
  return new Map([
    captured('files', { files }),
    captured('scripts', { steps }),
    captured('keys', { keys: [] }),
  ]);
}

const ops = (changes: Change[]) =>
  Object.fromEntries(
    planRun(changes).map(({ id, requires, inputs }) => [
      id,
      { requires, mayAppear: (inputs as { mayAppear?: true }).mayAppear },
    ]),
  );

test('on a fresh Node each declaration under the checkout waits for the clone in the same run', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(ops(changes)).toEqual({
    'files.file:~/.config/app/flag': { requires: [], mayAppear: undefined },
    'files.file:~/projects/api/app.toml': { requires: [clone], mayAppear: true },
    // The clone may supply the file the recipe declares absent, so its removal is in this run.
    'files.file:~/projects/api/old.conf': { requires: [clone], mayAppear: true },
    'files.link:~/.config/app/current': { requires: [clone], mayAppear: true },
    'settings.key:["~/projects/api/settings.json",["extensions"]]': {
      requires: [clone],
      mayAppear: undefined,
    },
    [clone]: { requires: [], mayAppear: undefined },
  });
  // Files keep their place ahead of scripts. The requirement, not the order, makes them wait.
  expect(planRun(changes).map(({ id }) => id)).toEqual([
    'files.file:~/.config/app/flag',
    'files.file:~/projects/api/app.toml',
    'files.file:~/projects/api/old.conf',
    'files.link:~/.config/app/current',
    'settings.key:["~/projects/api/settings.json",["extensions"]]',
    clone,
  ]);
  expect(changes.find(({ item }) => item === '~/projects/api/app.toml')).toMatchObject({
    action: 'install',
    detail: `recipes.yaml: use.api.compose.config at recipes.app-config.files.\${directory}/app.toml`,
  });
});

test('a settled clone is not run again, and the file is planned against what capture saw', async () => {
  const composed = await fleet();
  const existing = { path: '~/projects/api/app.toml', exists: true, sha256: sha256('old\n') };
  const changes = await plan(
    composed,
    observed(composed, { cloned: true, files: [existing] }),
    undefined,
    home,
  );
  expect(ops(changes)).toEqual({
    'files.file:~/.config/app/flag': { requires: [], mayAppear: undefined },
    'files.file:~/projects/api/app.toml': { requires: [], mayAppear: undefined },
    'files.link:~/.config/app/current': { requires: [], mayAppear: undefined },
    'settings.key:["~/projects/api/settings.json",["extensions"]]': {
      requires: [],
      mayAppear: undefined,
    },
  });
  const write = planRun(changes).find(({ id }) => id === 'files.file:~/projects/api/app.toml');
  expect(write?.inputs).toMatchObject({ replaces: sha256('old\n') });
});

test('a file capture saw is guarded as captured even when the clone runs first', async () => {
  const composed = await fleet();
  const existing = { path: '~/projects/api/app.toml', exists: true, sha256: sha256('old\n') };
  const changes = await plan(composed, observed(composed, { files: [existing] }), undefined, home);
  expect(ops(changes)['files.file:~/projects/api/app.toml']).toEqual({
    requires: [clone],
    mayAppear: undefined,
  });
});

test('a plan of the files alone leaves the requirement on the unplanned step out', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), ['files'], home);
  expect(planRun(changes, ['files']).map(({ id, requires }) => [id, requires])).toEqual([
    ['files.file:~/.config/app/flag', []],
    ['files.file:~/projects/api/app.toml', []],
    ['files.link:~/.config/app/current', []],
  ]);
});

test('files.yaml and keys.yaml declarations wait for nothing, as before', async () => {
  const composed = await fleet({
    'layers/base/files/.vimrc': 'set number\n',
    'layers/base/keys.yaml':
      'theme: {path: ~/.config/t.json, format: json, key: [theme], hold: enforce, value: dark}\n',
  });
  const run = planRun(await plan(composed, observed(composed), undefined, home));
  for (const id of ['files.file:~/.vimrc', 'settings.key:["~/.config/t.json",["theme"]]']) {
    expect(run.find((op) => op.id === id)).toMatchObject({ requires: [] });
    expect(run.find((op) => op.id === id)?.inputs).not.toHaveProperty('mayAppear');
  }
});

test('a removal a recipe declares under the checkout waits for the clone too', async () => {
  const composed = await fleet();
  const present = { path: '~/projects/api/old.conf', exists: true, sha256: sha256('old\n') };
  const changes = await plan(composed, observed(composed, { files: [present] }), undefined, home);
  expect(changes.find(({ item }) => item === '~/projects/api/old.conf')).toMatchObject({
    action: 'remove',
  });
  expect(ops(changes)['files.file:~/projects/api/old.conf']).toEqual({
    requires: [clone],
    mayAppear: undefined,
  });
});
