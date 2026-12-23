import type { Database } from 'bun:sqlite';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { runPushSchema } from '@handspike/api/run.js';
import type { RunPush } from '@handspike/api/run.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { applyPlan } from '../apply/apply.js';
import { applyFinisher } from '../apply/finisher.js';
import { at, nodeReporter } from '../apply/fixture.js';
import { planNode } from '../apply/plan.js';
import { behindStore } from '../database/behind.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { releaseStore } from '../database/releases.js';
import { requestHandlers } from '../requests/requests.js';
import { runPusher } from '../runs/push.js';
import { scriptedCalls } from '../runs/scripted-calls.js';
import {
  allFormulas,
  captured,
  clientCheckout,
  observedFiles,
  release,
  toolRecipe,
} from './fixture.js';
import { recordMissed } from './missed.js';

// A hold for a stage neither marks a Node behind nor clears one, on each path that applies:
// docs/procedures.md, "What a listing holds".

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const recipes = 'layers/base/recipes.yaml';
const clients = { procedure: 'update', stage: 'clients' };

let database: Database;
let folder = '';
let tick = 0;
let open = true;
// Whether the Agent answers a call. One that does not answer has still taken the push.
let agentAnswers = true;
let pushes: RunPush[];
let reporter: ReturnType<typeof nodeReporter>;
// An hour passes at each reading, so no wait after a run holds catch-up back.
const now = () => {
  tick += 1;
  return at(tick * 3_600_000);
};

beforeEach(() => {
  folder = makeScratchDirectory('hub-rollout-behind');
  database = openDatabase(join(folder, 'hub.db'));
  onTestFinished(() => database.close());
  tick = 0;
  open = true;
  agentAnswers = true;
  pushes = [];
  pairForTest(database, nodeA, at(0));
  reporter = nodeReporter(database, nodeA, now);
  reporter.report({ formulas: allFormulas, version });
});

const calls = () =>
  scriptedCalls({
    answer: ({ body }) => {
      if (!agentAnswers) {
        const taken = runPushSchema.safeParse(body);
        if (taken.success) {
          pushes.push(taken.data);
        }
        return { kind: 'no-answer', reason: 'The Agent did not answer within 50 ms.' };
      }
      const push = runPushSchema.parse(body);
      pushes.push(push);
      const { answer } = reporter.report({
        extra: [
          {
            kind: 'run',
            payload: {
              event: 'accepted',
              operations: push.operations.map(({ id }) => id),
              run: push.run,
            },
          },
        ],
        formulas: allFormulas,
        version,
      });
      const last = 'last' in answer ? answer.last : undefined;
      return {
        body: { entry: { ...last, log: reporter.log }, outcome: 'accepted', run: push.run },
        kind: 'answer',
        status: 202,
      };
    },
    open: () => open,
    version,
  });

const context = (checkout: string) => ({
  checkout,
  database,
  now,
  pushLocks: join(folder, 'push'),
  pusher: runPusher({ calls: calls(), database, now, sleep: async () => {}, version }),
  version,
  warn: () => {},
});

async function apply(checkout: string) {
  const planned = await planNode(context(checkout), nodeA, 'operator', { approveJobs: true });
  if (planned.kind === 'refused') {
    throw new Error(JSON.stringify(planned.refusal));
  }
  return applyPlan(context(checkout), planned.plan);
}

/** The Agent finishes its last run, and the Hub hears the files it then has. */
async function finish(
  checkout: string,
  files: Readonly<Record<string, string>>,
  first: NonNullable<Parameters<typeof reporter.report>[0]>['extra'] = [],
) {
  const { operations, run } = pushes.at(-1)!;
  await report(checkout, files, [
    ...first,
    ...operations.flatMap(({ id }) => [
      { kind: 'operation' as const, payload: { operation: id, run, status: 'working' } },
      {
        kind: 'operation' as const,
        payload: { detail: 'done', operation: id, run, status: 'completed' },
      },
    ]),
    { kind: 'run' as const, payload: { event: 'ended', run } },
  ]);
}

async function report(
  checkout: string,
  files: Readonly<Record<string, string>>,
  extra: NonNullable<Parameters<typeof reporter.report>[0]>['extra'] = [],
) {
  const { sent } = reporter.report({
    extra,
    formulas: allFormulas,
    observed: observedFiles(files),
    version,
  });
  await applyFinisher(context(checkout)).afterReport(nodeA, sent);
}

const isBehind = (node: NodeIdentity = nodeA) => behindStore(database).get(node) !== undefined;
const sent = () => pushes.map(({ operations }) => operations.map(({ id }) => id));
const edit = (checkout: string, path: string, text: string) =>
  writeFileSync(join(checkout, path), text);

const tool = 'files.file:~/tool';
const other = 'files.file:~/.other';
const unlisted = 'stages: [{name: only, on: {node: node-a}, steps: [{name: s, apply: x}]}]';
const update = 'fleet/procedures/update.yaml';
const listsTool = 'stages: [{name: clients, on: {tag: client}, rollout: [{use: tool}]}]';

test('an apply whose only work waits for a stage pushes nothing and leaves the Node not behind', async () => {
  expect(await apply(clientCheckout())).toMatchObject({ held: [{ id: tool }], kind: 'all-held' });
  expect(sent()).toEqual([]);
  expect(isBehind()).toBe(false);
});

test('a request from the Node’s CLI gets the same hold, and says the Node is not behind', async () => {
  const checkout = clientCheckout({ 'layers/base/grants.yaml': '- apply\n' });
  const handlers = requestHandlers(context(checkout));
  const answers = await Promise.all([
    handlers.plan(nodeA, ''),
    handlers.apply(nodeA, '', () => true),
  ]);
  const [plan, applied] = await Promise.all(answers.map(async (each) => each.json()));
  const held = [{ id: tool, reason: { rollout: clients } }];
  expect(plan).toMatchObject({ behind: null, outcome: 'planned', plan: { held, run: [] } });
  expect(applied).toMatchObject({ behind: null, held, outcome: 'held' });
  expect(sent()).toEqual([]);
});

test('an apply that finished everything else leaves the Node not behind', async () => {
  const checkout = clientCheckout({ 'layers/base/files/.other': 'other' });
  await apply(checkout);
  expect(sent()).toEqual([[other]]);
  expect(isBehind()).toBe(true);
  await finish(checkout, { '~/.other': 'other' });
  expect(sent()).toEqual([[other]]);
  expect(isBehind()).toBe(false);
});

test('a hold never clears a Node of work an earlier apply still owes it', async () => {
  const checkout = clientCheckout({ [update]: unlisted });
  open = false;
  await apply(checkout);
  expect(isBehind()).toBe(true);
  open = true;
  edit(checkout, update, listsTool);
  await report(checkout, {});
  await apply(checkout);
  expect(sent()).toEqual([]);
  expect(isBehind()).toBe(true);
  await release(database, checkout);
  await report(checkout, {});
  expect(sent()).toEqual([[tool]]);
  await finish(checkout, { '~/tool': 'v1' });
  expect(isBehind()).toBe(false);
});

test('a later apply that finishes other work does not settle what an earlier one still owes', async () => {
  const checkout = clientCheckout({ [update]: unlisted });
  open = false;
  await apply(checkout);
  open = true;
  edit(checkout, update, listsTool);
  mkdirSync(join(checkout, 'layers/base/files'), { recursive: true });
  edit(checkout, 'layers/base/files/.other', 'other');
  await apply(checkout);
  expect(sent()).toEqual([[other]]);
  await finish(checkout, { '~/.other': 'other' });
  // The first apply was to bring the listed file too, and it still has not.
  expect(isBehind()).toBe(true);
});

const draft = 'layers/base/files/.other';

test.each([
  ['while its run goes on', true],
  ['while the Node is away', false],
])(
  'a listed edit no apply covered, made %s, does not keep the Node behind for that apply',
  async (_when, online) => {
    const checkout = clientCheckout({ [draft]: 'other' });
    await release(database, checkout);
    await report(checkout, { '~/tool': 'v1' });
    open = online;
    await apply(checkout);
    open = true;
    edit(checkout, recipes, toolRecipe('v2'));
    if (!online) {
      await report(checkout, { '~/tool': 'v1' });
    }
    expect(sent()).toEqual([[other]]);
    await finish(checkout, { '~/.other': 'other', '~/tool': 'v1' });
    expect(isBehind()).toBe(false);
    // Nobody applied this edit, so no report sends it.
    edit(checkout, draft, 'draft');
    await report(checkout, { '~/.other': 'other', '~/tool': 'v1' });
    expect(sent()).toEqual([[other]]);
  },
);

test('a later edit to the listed declaration an apply delivered does not keep the Node behind for it', async () => {
  const checkout = clientCheckout();
  await release(database, checkout);
  await report(checkout, { '~/tool': 'drifted' });
  await apply(checkout);
  expect(sent()).toEqual([[tool]]);
  edit(checkout, recipes, toolRecipe('v2'));
  await finish(checkout, { '~/tool': 'v1' });
  expect(isBehind()).toBe(false);
});

const missed = () => releaseStore(database).missed(nodeA);

test('a release alone sends nothing to a Node that is not behind, and one that missed the stage catches up', async () => {
  const checkout = clientCheckout();
  await release(database, checkout);
  await report(checkout, {});
  expect(sent()).toEqual([]);
  recordMissed(database, nodeA, clients, 'unreached', now());
  await report(checkout, {});
  expect(sent()).toEqual([[tool]]);
  expect(missed()).toEqual([clients]);
  await finish(checkout, { '~/tool': 'v1' });
  expect(missed()).toEqual([]);
  expect(isBehind()).toBe(false);
});

test('a Node that missed a stage stays behind while a later edit to what it released is held', async () => {
  const checkout = clientCheckout();
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  edit(checkout, recipes, toolRecipe('v2'));
  await report(checkout, {});
  await apply(checkout);
  expect(sent()).toEqual([]);
  expect(isBehind()).toBe(true);
  edit(checkout, recipes, toolRecipe('v1'));
  await report(checkout, {});
  await finish(checkout, { '~/tool': 'v1' });
  expect(isBehind()).toBe(false);
});

test('what another stage holds does not keep a Node behind for the stage it missed', async () => {
  const checkout = clientCheckout({
    'fleet/procedures/more.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.other"}]}]',
    'layers/base/files/.other': 'other',
  });
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  await report(checkout, {});
  await finish(checkout, { '~/tool': 'v1' });
  expect(sent()).toEqual([[tool]]);
  expect(isBehind()).toBe(false);
});

test('a missed stage’s file that no operation can write keeps the Node behind', async () => {
  const checkout = clientCheckout();
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  const { sent: heard } = reporter.report({
    formulas: allFormulas,
    observed: {
      files: captured('files', { files: [{ exists: true, path: '~/tool', type: 'directory' }] }),
    },
    version,
  });
  await applyFinisher(context(checkout)).afterReport(nodeA, heard);
  expect(sent()).toEqual([]);
  expect(isBehind()).toBe(true);
});

test('a Node that matches all its missed stage released is not behind for a part the list gained since', async () => {
  const checkout = clientCheckout({ [draft]: 'other' });
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  edit(
    checkout,
    recipes,
    toolRecipe('v1').replace('use:', '      "~/tool2": {content: "new"}\nuse:'),
  );
  await report(checkout, {});
  const has = { '~/.other': 'other', '~/tool': 'v1' };
  await finish(checkout, has);
  expect(missed()).toEqual([]);
  expect(isBehind()).toBe(false);
  edit(checkout, draft, 'draft');
  await report(checkout, has);
  expect(sent()).toHaveLength(1);
});

test('a stage missed during an apply does not keep the Node behind for what that apply delivered', async () => {
  const checkout = clientCheckout({
    [draft]: 'other',
    'fleet/procedures/more.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.other"}]}]',
    'layers/base/files/.free': 'free',
  });
  await release(database, checkout);
  await release(database, checkout, { procedure: 'more', stage: 'only' });
  const has = { '~/.free': 'free', '~/.other': 'other', '~/tool': 'v1' };
  await report(checkout, { ...has, '~/.other': 'drifted' });
  await apply(checkout);
  recordMissed(database, nodeA, clients, 'run-in-progress', now());
  expect(missed()).toEqual([clients]);
  // The apply delivers the released text, and this edit to it waits for its own stage.
  edit(checkout, draft, 'v2');
  await finish(checkout, has);
  expect(missed()).toEqual([]);
  expect(isBehind()).toBe(false);
  // Nobody applied this edit, so no report sends it.
  edit(checkout, 'layers/base/files/.free', 'draft');
  await report(checkout, has);
  expect(sent()).toEqual([[other]]);
});

test('a stage missed while a push waits for its answer does not keep the Node behind for what that run delivers', async () => {
  const checkout = clientCheckout({
    [draft]: 'other',
    'fleet/procedures/more.yaml':
      'stages: [{name: only, on: {node: node-a}, rollout: [{file: "~/.other"}]}]',
    'layers/base/files/.free': 'free',
  });
  await release(database, checkout);
  await release(database, checkout, { procedure: 'more', stage: 'only' });
  const has = { '~/.free': 'free', '~/.other': 'other', '~/tool': 'v1' };
  await report(checkout, { ...has, '~/.other': 'drifted' });
  agentAnswers = false;
  await apply(checkout);
  agentAnswers = true;
  expect(behindStore(database).get(nodeA)?.reason).toBe('unreached');
  recordMissed(database, nodeA, clients, 'run-in-progress', now());
  // The Agent had taken the push, and this edit to what it delivers waits for its own stage.
  edit(checkout, draft, 'v2');
  const { operations, run } = pushes.at(-1)!;
  const accepted = { event: 'accepted', operations: operations.map(({ id }) => id), run };
  await finish(checkout, has, [{ kind: 'run', payload: accepted }]);
  expect(missed()).toEqual([]);
  expect(isBehind()).toBe(false);
  // Nobody applied this edit, so no report sends it.
  edit(checkout, 'layers/base/files/.free', 'draft');
  await report(checkout, has);
  expect(sent()).toEqual([[other]]);
});

test('a plan made before a later release does not end the stage the Node missed again', async () => {
  const checkout = clientCheckout();
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  reporter.report({ formulas: allFormulas, observed: observedFiles({ '~/tool': 'v1' }), version });
  const before = await planNode(context(checkout), nodeA, 'operator');
  if (before.kind === 'refused') {
    throw new Error(JSON.stringify(before.refusal));
  }
  expect(before.plan.missed).toEqual({ matched: [clients], owed: [] });

  edit(checkout, recipes, toolRecipe('v2'));
  await release(database, checkout);
  recordMissed(database, nodeA, clients, 'unreached', now());
  await applyPlan(context(checkout), before.plan);
  expect(missed()).toEqual([clients]);
  edit(checkout, recipes, toolRecipe('v3'));
  await report(checkout, { '~/tool': 'v1' });
  expect(missed()).toEqual([clients]);
  expect(isBehind()).toBe(true);
});
