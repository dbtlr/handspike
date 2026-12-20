import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { CaptureOutcome } from '../capture/types.js';
import { hostSchema } from '../fleet/schema.js';
import { scriptDigest, scriptThing } from '../formulas/scripts.js';
import { compose } from '../layers/compose.js';
import type { Composed } from '../layers/compose.js';
import { handspikeMiseFile } from '../packages/mise.js';
import { selectionDigest } from '../packages/selection.js';
import { plan } from './index.js';
import { planRun } from './run.js';
import type { Change } from './types.js';

// A step that takes a reference requiring a recipe's package waits for that package's operation
// in the same run. A package the plan leaves out is installed, so the step plans normally.

const recipes = `recipes:
  node-runtime:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "\${version}"}
    expose:
      runtime: {value: "node@\${version}", requires: [node]}
  service:
    inputs: [runtime]
    steps:
      start:
        inputs: {RUNTIME: "\${runtime}"}
        check: 'systemctl is-active web'
        apply: 'systemctl start web'
  unrelated:
    inputs: [version]
    packages:
      node: {manager: mise, name: node, version: "\${version}"}
    steps:
      start:
        check: 'systemctl is-active web'
        apply: 'systemctl start web'
use:
  runtime:
    recipe: node-runtime
    with: {version: "22"}
    compose:
      web: {recipe: service, with: {runtime: {ref: runtime}}}
`;

const home = '/home/user';
const node = 'packages.item:mise:node';
const start = scriptThing('runtime.web.start');

async function fleet(recipesYaml = recipes) {
  const dir = makeScratchDirectory('plan-recipe-packages');
  const files = { 'layers/base/recipes.yaml': recipesYaml };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return compose(dir, hostSchema.parse({ name: 'node-a', os: 'debian' }));
}

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

/** The Node with mise present, node installed or not, and the steps settled or not. */
function observed(composed: Composed, { installed = false, stepsSettled = false } = {}) {
  const mise = {
    installed: true,
    writable: true,
    markers: [],
    selection: selectionDigest(composed.packages, 'mise'),
    rows: installed
      ? [
          {
            manager: 'mise',
            name: 'node',
            versions: ['22.4.1'],
            reason: 'direct',
            outdated: false,
            declared: true,
            installedByHandspike: true,
          },
        ]
      : [],
    tools: installed
      ? [
          {
            name: 'node',
            files: [handspikeMiseFile],
            source: handspikeMiseFile,
            requested: '22',
            met: true,
            prunable: [],
          },
        ]
      : [],
    checks: installed
      ? [
          {
            item: { manager: 'mise', name: 'node', state: 'present', version: '22' },
            versions: ['22.4.1'],
            installedByHandspike: true,
          },
        ]
      : [],
  };
  const steps = stepsSettled
    ? [...composed.scripts.values()].map(
        ({ needsFacts: _f, prerequisites: _p, packagePrerequisites: _k, ...step }) => ({
          digest: scriptDigest(step),
          status: 'settled',
          thing: scriptThing(step.name),
        }),
      )
    : [];
  return new Map([
    captured('files', { files: [] }),
    captured('keys', { keys: [] }),
    captured('scripts', { steps }),
    captured('packages', {
      installed: false,
      writable: false,
      otherOwner: false,
      rows: [],
      selection: selectionDigest(composed.packages, 'brew'),
      checks: [],
      markers: [],
      mise,
    }),
  ]);
}

const requirements = (changes: Change[]) =>
  Object.fromEntries(planRun(changes).map(({ id, requires }) => [id, requires]));

test('a step waits in the same run for the package its reference requires', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)).toEqual({
    [start]: [node],
    [node]: [],
  });
});

test('a package the plan finds installed within its bounds is not planned, and the step is', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed, { installed: true }), undefined, home);
  expect(requirements(changes)).toEqual({ [start]: [] });
});

test('a clean repeat plans nothing', async () => {
  const composed = await fleet();
  const settled = observed(composed, { installed: true, stepsSettled: true });
  expect(await plan(composed, settled, undefined, home)).toEqual([]);
});

test('a settled step is not run again when only the package needs installing', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed, { stepsSettled: true }), undefined, home);
  expect(requirements(changes)).toEqual({ [node]: [] });
});

test('a step that takes no such reference waits for nothing, however the recipe declares', async () => {
  const composed = await fleet(`${recipes.split('use:')[0]}use:
  site: {recipe: unrelated, with: {version: "22"}}
`);
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)).toEqual({ [scriptThing('site.start')]: [], [node]: [] });
  // Scripts keep their place before packages, so the step runs ahead of the install.
  expect(planRun(changes).map(({ id }) => id)).toEqual([scriptThing('site.start'), node]);
});

test('a plan of the steps alone leaves the requirement on the unplanned package out', async () => {
  const composed = await fleet();
  const changes = await plan(composed, observed(composed), ['scripts'], home);
  expect(planRun(changes, ['scripts']).map(({ id, requires }) => [id, requires])).toEqual([
    [start, []],
  ]);
});

test('a recipe file and key wait for the package their reference requires', async () => {
  const composed = await fleet(`${recipes.split('use:')[0]}  runtime-config:
    inputs: [runtime]
    files:
      "~/.config/web/runtime": {content: "\${runtime}\\n"}
    keys:
      editor:
        path: "~/.config/web/settings.json"
        format: json
        key: [runtime]
        hold: enforce
        value: "\${runtime}"
use:
  runtime:
    recipe: node-runtime
    with: {version: "22"}
    compose:
      config: {recipe: runtime-config, with: {runtime: {ref: runtime}}}
`);
  const file = 'files.file:~/.config/web/runtime';
  const key = 'settings.key:["~/.config/web/settings.json",["runtime"]]';
  const changes = await plan(composed, observed(composed), undefined, home);
  expect(requirements(changes)).toEqual({ [file]: [node], [key]: [node], [node]: [] });
  // With the package installed, both plan with the requirement already true.
  const installed = await plan(composed, observed(composed, { installed: true }), undefined, home);
  expect(requirements(installed)).toEqual({ [file]: [], [key]: [] });
});
