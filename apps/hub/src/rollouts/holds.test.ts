import type { Database } from 'bun:sqlite';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describePlan } from '@handspike/api/describe.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { holdReasonSchema } from '@handspike/api/requests.js';
import { readRollouts } from '@handspike/engine/fleet/rollouts.js';
import { jobDigest } from '@handspike/engine/jobs/schema.js';
import type { Job } from '@handspike/engine/jobs/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { at, nodeReporter } from '../apply/fixture.js';
import type { NodeReport } from '../apply/fixture.js';
import { planNode, planPart, planView } from '../apply/plan.js';
import type { NodePlan } from '../apply/plan.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { composeNode } from '../fleet-node.js';
import {
  allFormulas,
  captured,
  clientCheckout,
  observedFiles,
  observedSteps,
  release,
  toolRecipe,
} from './fixture.js';

// What a listing holds, and what a release lets through: docs/procedures.md, "What a listing holds"
// and "What a stage releases".

const nodeA = nodeIdentitySchema.parse('node-a');
const nodeB = nodeIdentitySchema.parse('node-b');
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-rollout-holds'), 'hub.db'));
  onTestFinished(() => database.close());
  pairForTest(database, nodeA, at(0));
  pairForTest(database, nodeB, at(0));
});

type Observed = NonNullable<NodeReport['observed']>;

const reports = (node = nodeA, observed: Observed = {}) => {
  const reporter = nodeReporter(database, node);
  reporter.report({ formulas: allFormulas, observed });
  return (more: Observed) => reporter.report({ formulas: allFormulas, observed: more });
};

const outcome = async (checkout: string, startedBy: 'operator' | 'report', node = nodeA) =>
  planNode({ checkout, database, now: () => at(5) }, node, startedBy, { approveJobs: true });

async function planned(
  checkout: string,
  startedBy: 'operator' | 'report' = 'operator',
  node = nodeA,
): Promise<NodePlan> {
  const result = await outcome(checkout, startedBy, node);
  if (result.kind !== 'planned') {
    throw new Error(JSON.stringify(result.refusal));
  }
  return result.plan;
}

/** The operations a plan sends, and the ones it holds for a stage's release or behind one. */
const split = ({ held, run }: NodePlan) => ({
  held: held.map(({ id }) => id),
  run: run.map(({ operation }) => operation.id).filter((id) => id !== 'packages.updates:policy'),
});

const edit = (checkout: string, path: string, text: string) => {
  mkdirSync(dirname(join(checkout, path)), { recursive: true });
  writeFileSync(join(checkout, path), text);
};

const recipes = 'layers/base/recipes.yaml';
const waiting = {
  kind: 'requires-held',
  operation: 'stage clients of procedure update',
  rollout: { procedure: 'update', stage: 'clients' },
};

test.each(['operator', 'report'] as const)(
  'a change to a listed declaration is held in a plan started by the %s, and other work proceeds',
  async (startedBy) => {
    reports();
    const checkout = clientCheckout({ 'layers/base/files/.other': 'other' });
    const plan = await planned(checkout, startedBy);
    expect(split(plan)).toEqual({ held: ['files.file:~/tool'], run: ['files.file:~/.other'] });
    expect(plan.held[0]?.reason).toEqual(waiting);
    expect(describePlan(planView(plan)).join('\n')).toMatch(
      /~\/tool.*it waits for stage clients of procedure update to release it/u,
    );
  },
);

test('a client that does not know the new hold reads a sentence that names the stage', () => {
  const { rollout: _rollout, ...known } = holdReasonSchema.options[2].parse(waiting);
  expect(known).toEqual({ kind: 'requires-held', operation: 'stage clients of procedure update' });
});

test('a Node outside the stage is not held, though it declares the same thing', async () => {
  reports();
  const checkout = clientCheckout({
    'fleet/procedures/update.yaml':
      'stages: [{name: clients, on: {node: node-b}, rollout: [{use: tool}]}]',
  });
  expect(split(await planned(checkout))).toEqual({ held: [], run: ['files.file:~/tool'] });
});

test('a Node that already matches has nothing held', async () => {
  reports(nodeA, observedFiles({ '~/tool': 'v1' }));
  expect(split(await planned(clientCheckout()))).toEqual({ held: [], run: [] });
});

test('work that depends on a held operation is held with it', async () => {
  reports();
  const checkout = clientCheckout({
    [recipes]: `recipes:
  tool:
    files: {"~/tool": {content: v1}}
    expose: {path: {value: "~/tool", requires: ["~/tool"]}}
  consumer:
    inputs: [path]
    steps: {use: {inputs: {P: "\${path}"}, check: test -f used, apply: touch used}}
use:
  tool: {recipe: tool}
  consumer: {recipe: consumer, with: {path: {ref: tool.path}}}
`,
  });
  const plan = await planned(checkout);
  expect(split(plan)).toEqual({
    held: ['files.file:~/tool', 'scripts.step:consumer.use'],
    run: [],
  });
  expect(plan.held[1]?.reason).toEqual({ kind: 'requires-held', operation: 'files.file:~/tool' });
});

test('a procedure file that breaks a rule refuses the plan of a Node no stage selects', async () => {
  reports();
  const checkout = clientCheckout({
    'fleet/procedures/other.yaml':
      'stages: [{name: only, on: {node: node-b}, rollout: [{use: tol}]}]',
  });
  expect(await outcome(checkout, 'operator')).toEqual({
    kind: 'refused',
    refusal: {
      detail: expect.stringMatching(
        /fleet\/procedures\/other\.yaml.*stage only, rollout entry use tol/u,
      ),
      kind: 'planning-failed',
    },
  });
  edit(checkout, 'fleet/procedures/other.yaml', 'stages: [');
  expect(await outcome(checkout, 'report')).toMatchObject({ kind: 'refused' });
});

test('a release lets its exact text through on both paths, drift repair included, until the next edit', async () => {
  const report = reports();
  const checkout = clientCheckout();
  await release(database, checkout);
  const through = { held: [], run: ['files.file:~/tool'] };
  expect(split(await planned(checkout))).toEqual(through);
  expect(split(await planned(checkout, 'report'))).toEqual(through);
  report(observedFiles({ '~/tool': 'v1' }));
  expect(split(await planned(checkout))).toEqual({ held: [], run: [] });
  // Something else on the Node changed it.
  report(observedFiles({ '~/tool': 'drifted' }));
  expect(split(await planned(checkout))).toEqual(through);
  edit(checkout, recipes, toolRecipe('v2'));
  expect(split(await planned(checkout))).toEqual({ held: ['files.file:~/tool'], run: [] });
});

test('an edit back to an earlier text is held once a later release replaced it', async () => {
  reports(nodeA, observedFiles({ '~/tool': 'v2' }));
  const checkout = clientCheckout();
  await release(database, checkout);
  edit(checkout, recipes, toolRecipe('v2'));
  await release(database, checkout);
  expect(split(await planned(checkout))).toEqual({ held: [], run: [] });
  edit(checkout, recipes, toolRecipe('v1'));
  expect(split(await planned(checkout))).toEqual({ held: ['files.file:~/tool'], run: [] });
});

test('a Node of the release takes only its own text, and one added later takes any text of it', async () => {
  reports();
  const recipe = `recipes:
  tool:
    inputs: [place]
    files: {"~/tool": {content: "\${place}"}}
use: {tool: {recipe: tool, with: {place: "\${place}"}}}
`;
  const checkout = clientCheckout({
    'layers/base/variables.yaml': 'place: one\n',
    'layers/host-node-b/variables.yaml': 'place: two\n',
    [recipes]: recipe,
  });
  await release(database, checkout);
  edit(checkout, 'layers/host-node-a/variables.yaml', 'place: two\n');
  expect(split(await planned(checkout)).held).toEqual(['files.file:~/tool']);
  const nodeC = nodeIdentitySchema.parse('node-c');
  pairForTest(database, nodeC, at(0));
  reports(nodeC);
  edit(checkout, 'fleet/hosts/node-c.yaml', 'name: node-c\nos: debian\ntags: [client]\n');
  expect(split(await planned(checkout, 'operator', nodeC)).run).toEqual(['files.file:~/tool']);
  edit(checkout, 'layers/host-node-c/variables.yaml', 'place: three\n');
  expect(split(await planned(checkout, 'operator', nodeC)).held).toEqual(['files.file:~/tool']);
});

test('a renamed stage or procedure starts again with nothing released', async () => {
  reports();
  const checkout = clientCheckout();
  await release(database, checkout);
  const file = 'fleet/procedures/update.yaml';
  edit(checkout, file, 'stages: [{name: renamed, on: {tag: client}, rollout: [{use: tool}]}]');
  expect((await planned(checkout)).held[0]?.reason).toMatchObject({
    rollout: { procedure: 'update', stage: 'renamed' },
  });
  rmSync(join(checkout, file));
  expect(split(await planned(checkout)).run).toEqual(['files.file:~/tool']);
});

const job: Job = {
  args: [],
  availability: 'session',
  catchUp: false,
  command: '/usr/bin/true',
  log: '~/job.log',
  schedule: { everyMinutes: 15 },
};
const jobText = '{command: /usr/bin/true, log: "~/job.log", schedule: {everyMinutes: 15}}';
const observedJobs = (...names: readonly string[]) => ({
  jobs: captured('jobs', {
    rows: names.map((name) => ({
      digest: jobDigest(job),
      installation: crypto.randomUUID(),
      installedAt: at(0),
      name,
      registered: true,
      schedule: job.schedule,
      system: false,
    })),
    session: true,
    zone: 'UTC',
  }),
});
const withJob = (name: string) => toolRecipe('v1', `    jobs:\n      ${name}: ${jobText}\n`);

test('before the first release of a stage every withdrawal on its Nodes is held, whatever it takes away', async () => {
  reports(nodeA, { ...observedFiles({ '~/tool': 'v1' }), ...observedJobs('unrelated') });
  const checkout = clientCheckout();
  const plan = await planned(checkout);
  expect(split(plan)).toEqual({ held: ['jobs.schedule:unrelated'], run: [] });
  expect(plan.held[0]?.reason).toMatchObject({ rollout: { unknownParts: true } });
  expect(describePlan(planView(plan)).join('\n')).toMatch(
    /stage clients of procedure update has not released all it lists yet.*every withdrawal/u,
  );
  await release(database, checkout);
  expect(split(await planned(checkout)).run).toEqual(['jobs.schedule:unrelated']);
});

test('a part that a listed use placed and an edit renamed is held until the stage releases that it is gone', async () => {
  reports(nodeA, { ...observedFiles({ '~/tool': 'v1' }), ...observedJobs('report-old') });
  const checkout = clientCheckout({ [recipes]: withJob('report-old') });
  await release(database, checkout);
  expect(split(await planned(checkout))).toEqual({ held: [], run: [] });
  edit(checkout, recipes, withJob('report-new'));
  expect(split(await planned(checkout))).toEqual({
    held: ['jobs.schedule:report-new', 'jobs.schedule:report-old'],
    run: [],
  });
  await release(database, checkout);
  expect(split(await planned(checkout))).toEqual({
    held: [],
    run: ['jobs.schedule:report-new', 'jobs.schedule:report-old'],
  });
});

const listsBoth =
  'stages: [{name: clients, on: {tag: client}, rollout: [{use: tool}, {use: reporter}]}]';
const withReporter = (name: string) =>
  `recipes:
  tool: {files: {"~/tool": {content: v1}}}
  reporter: {jobs: {${name}: ${jobText}}}
use: {tool: {recipe: tool}, reporter: {recipe: reporter}}
`;

test('a use listed after the stage’s first release keeps every withdrawal held until a release covers it', async () => {
  reports(nodeA, { ...observedFiles({ '~/tool': 'v1' }), ...observedJobs('report-old') });
  const checkout = clientCheckout({ [recipes]: withReporter('report-old') });
  await release(database, checkout);
  edit(checkout, 'fleet/procedures/update.yaml', listsBoth);
  edit(checkout, recipes, withReporter('report-new'));
  const both = ['jobs.schedule:report-new', 'jobs.schedule:report-old'];
  const plan = await planned(checkout);
  expect(split(plan)).toEqual({ held: both, run: [] });
  expect(describePlan(planView(plan)).join('\n')).toMatch(
    /stage clients of procedure update has not released all it lists yet.*every withdrawal/u,
  );
  await release(database, checkout);
  expect(split(await planned(checkout))).toEqual({ held: [], run: both });
});

test('a single entry holds the withdrawal on a Node that stopped declaring it while another still does', async () => {
  reports(nodeA, observedJobs('nightly', 'other'));
  const checkout = clientCheckout({
    'fleet/procedures/update.yaml':
      'stages: [{name: clients, on: {tag: client}, rollout: [{job: nightly}]}]',
    'layers/base/jobs.yaml': `nightly: ${jobText}\nother: ${jobText}\n`,
    [recipes]: '',
  });
  await release(database, checkout);
  edit(checkout, 'layers/base/jobs.yaml', '');
  edit(checkout, 'layers/host-node-b/jobs.yaml', `nightly: ${jobText}\n`);
  expect(split(await planned(checkout))).toEqual({
    held: ['jobs.schedule:nightly'],
    run: ['jobs.schedule:other'],
  });
  await release(database, checkout);
  expect(split(await planned(checkout)).held).toEqual([]);
});

test('a removal by state: absent is held like any other operation', async () => {
  reports(nodeA, observedFiles({ '~/tool': 'v1' }));
  const checkout = clientCheckout({
    'fleet/procedures/update.yaml':
      'stages: [{name: clients, on: {tag: client}, rollout: [{file: "~/tool"}]}]',
    'layers/base/files.yaml': '"~/tool": {state: absent}\n',
    [recipes]: '',
  });
  expect(split(await planned(checkout)).held).toEqual(['files.file:~/tool']);
  await release(database, checkout);
  expect(split(await planned(checkout)).run).toEqual(['files.file:~/tool']);
});

const chain = (consumer: string) => `producer:
  outputs: [place]
  check: test -f producer
  apply: touch producer
consumer:
  inputs: {PLACE: {step: producer, output: place}}
  check: test -f consumer
  apply: ${consumer}
`;
const listing = (step: string) =>
  `stages: [{name: clients, on: {tag: client}, rollout: [{step: ${step}}]}]`;

async function settledChain(checkout: string) {
  const { scripts } = await composeNode(checkout, nodeA);
  return observedSteps([...scripts.values()]);
}

test('a settled listed step still supplies an unlisted consumer, by a read that never applies it', async () => {
  const checkout = clientCheckout({
    'fleet/procedures/update.yaml': listing('producer'),
    'layers/base/scripts.yaml': chain('touch consumer'),
    [recipes]: '',
  });
  reports(nodeA, await settledChain(checkout));
  edit(checkout, 'layers/base/scripts.yaml', chain('touch other'));
  const plan = await planned(checkout);
  expect(split(plan)).toEqual({
    held: [],
    run: ['scripts.outputs:producer', 'scripts.step:consumer'],
  });
  expect(plan.run[1]?.operation.requires).toEqual(['scripts.outputs:producer']);
  await release(database, checkout);
  expect(split(await planned(checkout)).run).toEqual([
    'scripts.step:producer',
    'scripts.step:consumer',
  ]);
});

test('a held consumer leaves no read of its producer behind', async () => {
  const checkout = clientCheckout({
    'fleet/procedures/update.yaml': listing('consumer'),
    'layers/base/scripts.yaml': chain('touch consumer'),
    [recipes]: '',
  });
  reports(nodeA, await settledChain(checkout));
  edit(checkout, 'layers/base/scripts.yaml', chain('touch other'));
  expect(split(await planned(checkout))).toEqual({ held: ['scripts.step:consumer'], run: [] });
});

const stepUse = (name: string) =>
  `recipes: {tool: {steps: {install: {check: test -f x, apply: touch x}}}}\nuse: {${name}: {recipe: tool}}\n`;

test('a renamed use keeps its steps’ checks only when the stage releases the new names', async () => {
  const checkout = clientCheckout({ [recipes]: stepUse('tool') });
  const host = { ...(await composeNode(checkout, nodeA)).host };
  reports(nodeA, observedSteps([...(await compose(checkout, host)).scripts.values()]));
  await release(database, checkout);
  edit(checkout, recipes, stepUse('tool2'));
  edit(
    checkout,
    'fleet/procedures/update.yaml',
    'stages: [{name: clients, on: {tag: client}, rollout: [{use: tool2}]}]',
  );
  const move = 'scripts.move:["tool.install","tool2.install"]';
  expect(split(await planned(checkout)).held).toEqual([move]);
  await release(database, checkout);
  expect(split(await planned(checkout)).run).toEqual([move]);
});

test('a renamed listed step moves in its own stage, though another stage of the Node has never run', async () => {
  const checkout = clientCheckout({
    'fleet/procedures/other.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.other"}]}]',
    'layers/base/files/.other': 'other',
    [recipes]: stepUse('tool'),
  });
  reports(nodeA, observedSteps([...(await composeNode(checkout, nodeA)).scripts.values()]));
  edit(checkout, recipes, stepUse('tool').replace('install', 'setup'));
  const stages = await readRollouts(checkout);
  const part = await planPart({ checkout, database, now: () => at(5), stages }, nodeA, {
    procedure: 'update',
    stage: 'clients',
  });
  expect(part).toMatchObject({
    declarations: [{ name: 'step tool.setup' }],
    run: [{ operation: { id: 'scripts.move:["tool.install","tool.setup"]' } }],
  });
  expect(part).not.toHaveProperty('declarations.0.problem');
  // An unlisted step's rename still waits for the stage that may have placed it.
  edit(
    checkout,
    'fleet/procedures/update.yaml',
    'stages: [{name: s, on: {node: node-a}, steps: [{name: x, apply: y}]}]',
  );
  expect((await planned(checkout)).held).toMatchObject([
    { id: 'files.file:~/.other' },
    { reason: { rollout: { procedure: 'other', unknownParts: true } } },
  ]);
});

test('no stage holds the start of a drift check on a listed file that already matches', async () => {
  reports(nodeA, observedFiles({ '~/tool': 'v1' }, {}));
  const plan = await planned(clientCheckout());
  expect(split(plan)).toEqual({ held: [], run: ['files.file:~/tool'] });
});

test('a stage holds the end of a drift check on a listed file that its Node stops declaring', async () => {
  reports(nodeA, observedFiles({ '~/tool': 'v1' }, { '~/tool': 'v1' }));
  const checkout = clientCheckout();
  await release(database, checkout);
  edit(checkout, 'layers/host-node-a/recipes.yaml', 'use: {tool: null}\n');
  expect(split(await planned(checkout))).toEqual({ held: ['files.retire:~/tool'], run: [] });
});
