import type { Database } from 'bun:sqlite';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { monitorDigest } from '@handspike/engine/capture/sources/keys.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import { target } from '@handspike/engine/settings/hold.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { accessFixture } from '../access/fixture.js';
import { at, nodeReporter } from '../apply/fixture.js';
import type { NodeReport } from '../apply/fixture.js';
import { planPart } from '../apply/plan.js';
import { recordAccessRoute } from '../database/access-routes.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { composeNode } from '../fleet-node.js';
import { allFormulas, captured, clientCheckout, observedFiles, observedSteps } from './fixture.js';

// A Node's part of a rollout stage: docs/procedures.md, "How a rollout stage runs".

const nodeA = nodeIdentitySchema.parse('node-a');
const recipes = 'layers/base/recipes.yaml';
const steps = 'layers/base/scripts.yaml';
const update = 'fleet/procedures/update.yaml';
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-rollout-part'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, nodeA, at(0));
});

const reports = (observed: NonNullable<NodeReport['observed']> = {}) =>
  nodeReporter(database, nodeA).report({ formulas: allFormulas, observed });
const lists = (...entries: readonly string[]) =>
  `stages: [{name: clients, on: {tag: client}, rollout: [${entries.join(', ')}]}]`;

async function part(checkout: string) {
  const stages = await readRollouts(checkout);
  const planned = await planPart({ checkout, database, now: () => at(5), stages }, nodeA, {
    procedure: 'update',
    stage: 'clients',
  });
  if (planned.kind === 'refused') {
    throw new Error(JSON.stringify(planned.refusal));
  }
  return {
    declarations: planned.declarations.map(({ name, operations, problem }) => ({
      name,
      operations,
      ...(problem !== undefined && { problem }),
    })),
    run: planned.run.map(({ operation }) => operation),
  };
}
const ids = (run: Awaited<ReturnType<typeof part>>['run']) => run.map(({ id }) => id);

async function settled(checkout: string, names?: readonly string[]) {
  const { scripts } = await composeNode(checkout, nodeA);
  return observedSteps(
    [...scripts.values()].filter(({ name }) => names === undefined || names.includes(name)),
  );
}

test('a part carries the listed changes alone, whatever else is pending', async () => {
  reports();
  const checkout = clientCheckout({
    'layers/base/files/.other': 'other',
    [steps]: 'own: {check: test -f own, apply: touch own}\n',
  });
  const { declarations, run } = await part(checkout);
  expect(ids(run)).toEqual(['files.file:~/tool']);
  expect(declarations).toEqual([{ name: 'file ~/tool', operations: ['files.file:~/tool'] }]);
});

test('a Node that matches has a part without operations and without a problem', async () => {
  reports(observedFiles({ '~/tool': 'v1' }));
  expect(await part(clientCheckout())).toEqual({
    declarations: [{ name: 'file ~/tool', operations: [] }],
    run: [],
  });
});

test('a listed file that matches without a drift check is no work of the stage, and holds up nothing that waits for it', async () => {
  const checkout = clientCheckout({
    [recipes]: `recipes:
  config: {files: {"~/conf": {content: "c"}}, expose: {file: {value: "~/conf", requires: ["~/conf"]}}}
  tool:
    inputs: [conf]
    steps: {use: {inputs: {CONF: "\${conf}"}, check: test -f used, apply: touch used}}
use:
  config: {recipe: config}
  tool: {recipe: tool, with: {conf: {ref: config.file}}}
`,
  });
  reports(observedFiles({ '~/conf': 'c' }, {}));
  // The unlisted file only lacks its check, so the listed step does not wait for work outside the list.
  expect(await part(checkout)).toMatchObject({
    declarations: [{ name: 'step tool.use', operations: ['scripts.step:tool.use'] }],
    run: [{ id: 'scripts.step:tool.use', requires: [] }],
  });
  reports(observedFiles({ '~/tool': 'v1' }, {}));
  expect(await part(clientCheckout())).toEqual({
    declarations: [{ name: 'file ~/tool', operations: [] }],
    run: [],
  });
});

const chain = (consumer: string, producer = 'touch producer') => `producer:
  outputs: [place]
  check: test -f producer
  apply: ${producer}
consumer:
  inputs: {PLACE: {step: producer, output: place}}
  check: test -f consumer
  apply: ${consumer}
`;

test('a listed step gets the output of an unlisted one by its check, never by its apply', async () => {
  const checkout = clientCheckout({
    [recipes]: '',
    [steps]: chain('touch consumer'),
    [update]: lists('{step: consumer}'),
  });
  reports(await settled(checkout));
  writeFileSync(join(checkout, steps), chain('touch other'));
  const { declarations, run } = await part(checkout);
  expect(run.map(({ formula, id, requires }) => ({ formula, id, requires }))).toEqual([
    { formula: 'scripts.outputs', id: 'scripts.outputs:producer', requires: [] },
    {
      formula: 'scripts.step',
      id: 'scripts.step:consumer',
      requires: ['scripts.outputs:producer'],
    },
  ]);
  expect(declarations).toEqual([{ name: 'step consumer', operations: ['scripts.step:consumer'] }]);
});

test('a listed declaration that waits for unlisted work that is not settled is a problem, and is not sent', async () => {
  const checkout = clientCheckout({
    [recipes]: '',
    [steps]: chain('touch consumer'),
    [update]: lists('{step: consumer}'),
  });
  reports();
  const { declarations, run } = await part(checkout);
  expect(run).toEqual([]);
  expect(declarations).toEqual([
    {
      name: 'step consumer',
      operations: [],
      problem: expect.stringMatching(
        /waits for work this stage does not list: check producer.*Apply node-a first/u,
      ),
    },
  ]);
});

test('a listed declaration that no operation can bring about is a problem', async () => {
  reports({
    files: captured('files', { files: [{ exists: true, path: '~/tool', type: 'directory' }] }),
  });
  expect((await part(clientCheckout())).declarations).toEqual([
    { name: 'file ~/tool', operations: [], problem: expect.stringMatching(/directory.*~\/tool/u) },
  ]);
});

test('a setting whose declaration leaves the Node’s own value in place matches', async () => {
  const checkout = clientCheckout({
    'layers/base/keys.yaml':
      'theme: {path: ~/.editor.json, format: json, key: [theme], hold: default, value: dark}\n',
    [recipes]: '',
    [update]: lists('{key: theme}'),
  });
  const { keys } = await composeNode(checkout, nodeA);
  const { format, key, path } = keys!.get('theme')!;
  reports({
    keys: captured('keys', {
      keys: [
        {
          format,
          key,
          monitored: monitorDigest(format, target(keys!.get('theme')!, '/home/user')),
          path,
          state: 'different',
        },
      ],
    }),
  });
  expect(await part(checkout)).toEqual({
    declarations: [{ name: 'key theme', operations: [] }],
    run: [],
  });
});

const everyQuarter = 'log: ~/job.log, schedule: {everyMinutes: 15}';

test('the approval of the procedure covers a job, a job for another account and a network change', async () => {
  reports({
    jobs: captured('jobs', { accounts: ['backup'], rows: [], session: true, zone: 'UTC' }),
  });
  const checkout = clientCheckout({
    'layers/base/jobs.yaml': `own: {command: /usr/bin/true, ${everyQuarter}}
other: {command: /usr/bin/true, account: backup, availability: unattended, log: /var/log/b.log, schedule: {everyMinutes: 15}}
`,
    [recipes]: '',
    [steps]: 'route: {changesNetwork: true, check: test -f route, apply: touch route}\n',
    [update]: lists('{job: own}', '{job: other}', '{step: route}'),
  });
  const { run } = await part(checkout);
  expect(run.map(({ attended, id, network }) => ({ attended, id, network }))).toEqual([
    { attended: true, id: 'scripts.step:route', network: 'agent' },
    { attended: true, id: 'jobs.schedule:other', network: undefined },
    { attended: true, id: 'jobs.schedule:own', network: undefined },
  ]);
});

test('work that needs sudo is sent without a password, as a procedure’s step is', async () => {
  reports();
  const checkout = clientCheckout({
    [recipes]: '',
    [steps]:
      'root: {elevation: root, check: test -f x, apply: touch x}\nlisted: {elevation: sudo, passwordlessSudo: [{command: /usr/bin/true, args: []}], check: test -f y, apply: touch y}\n',
    [update]: lists('{step: root}', '{step: listed}'),
  });
  const { declarations, run } = await part(checkout);
  expect(ids(run)).toEqual(['scripts.step:root', 'scripts.step:listed']);
  expect(declarations.every(({ problem }) => problem === undefined)).toBe(true);
});

test('a listed package waits for a changed update policy, which is unlisted work', async () => {
  reports();
  const checkout = clientCheckout({
    'layers/base/packages.yaml':
      'items: [{manager: apt, name: jq}, {manager: apt, name: curl, version: latest, autoUpdate: true}]\n',
    [recipes]: '',
    [update]: lists('{package: "apt:jq"}'),
  });
  expect((await part(checkout)).declarations).toEqual([
    { name: 'package apt:jq', operations: [], problem: expect.any(String) },
  ]);
});

test('a network change that needs the operator’s identity file is a problem', async () => {
  reports();
  recordAccessRoute(database, nodeA, (await accessFixture()).ssh);
  const checkout = clientCheckout({
    [recipes]: '',
    [steps]: 'route: {changesNetwork: true, check: test -f route, apply: touch route}\n',
    [update]: lists('{step: route}'),
  });
  expect((await part(checkout)).declarations[0]?.problem).toMatch(/administrator identity file/u);
});
