import type { Database } from 'bun:sqlite';
import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { planDigestSchema } from '@handspike/api/requests.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { planDigest } from './digest.js';
import { at, nodeACheckout, nodeReporter } from './fixture.js';
import { planNode } from './plan.js';
import type { NodePlan } from './plan.js';

const nodeA = nodeIdentitySchema.parse('node-a');
let database: Database;

beforeEach(() => {
  database = openDatabase(join(makeScratchDirectory('hub-digest'), 'hub.db'));
  nodeCredentials(database).pair(nodeA, at(0));
});

afterEach(() => {
  database.close();
});

const planned = async (checkout: string, plannedAt = at(5)): Promise<NodePlan> => {
  const outcome = await planNode({ checkout, database, now: () => plannedAt }, nodeA, 'operator');
  if (outcome.kind !== 'planned') {
    throw new Error(`Refused: ${outcome.refusal.kind}`);
  }
  return outcome.plan;
};

test('a digest is SHA-256 in lowercase hexadecimal', async () => {
  nodeReporter(database, nodeA).report();
  const digest = planDigest(await planned(nodeACheckout({ '.zshrc': 'export A=1\n' })));
  expect(planDigestSchema.parse(digest)).toBe(digest);
});

test('two plans of the same state and checkout, made at different times, have one digest and the same operation identities', async () => {
  nodeReporter(database, nodeA).report();
  const checkout = nodeACheckout({ '.vimrc': 'set number\n', '.zshrc': 'export A=1\n' });
  const first = await planned(checkout, at(5));
  const second = await planned(checkout, at(60_000));
  expect(second.run.map(({ operation }) => operation.id)).toEqual(
    first.run.map(({ operation }) => operation.id),
  );
  expect(first.run.length).toBe(2);
  expect(planDigest(second)).toBe(planDigest(first));
});

test("changing an operation's input changes the digest", async () => {
  nodeReporter(database, nodeA).report();
  const before = await planned(nodeACheckout({ '.zshrc': 'export A=1\n' }));
  const after = await planned(nodeACheckout({ '.zshrc': 'export A=2\n' }));
  expect(after.run.map(({ operation }) => operation.id)).toEqual(
    before.run.map(({ operation }) => operation.id),
  );
  expect(planDigest(after)).not.toBe(planDigest(before));
});

test('a new report, which moves the state the plan is made from, changes the digest', async () => {
  const reporter = nodeReporter(database, nodeA);
  reporter.report();
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const before = await planned(checkout);
  reporter.report({ observed: { git: { provider: 'git', status: 'absent', summary: 'still' } } });
  const after = await planned(checkout);
  expect(after.basis).not.toEqual(before.basis);
  expect(planDigest(after)).not.toBe(planDigest(before));
});

test('a change to the checkout that adds an operation changes the digest', async () => {
  nodeReporter(database, nodeA).report();
  const before = await planned(nodeACheckout({ '.zshrc': 'export A=1\n' }));
  const after = await planned(
    nodeACheckout({ '.vimrc': 'set number\n', '.zshrc': 'export A=1\n' }),
  );
  expect(planDigest(after)).not.toBe(planDigest(before));
});

test('an operation held back rather than sent changes the digest', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const reporter = nodeReporter(database, nodeA);
  reporter.report();
  const sent = await planned(checkout);
  const held = {
    ...sent,
    held: sent.run.map(({ description, operation }) => ({
      description,
      id: operation.id,
      reason: { kind: 'attended' } as const,
    })),
    run: [],
  };
  expect(planDigest(held)).not.toBe(planDigest(sent));
});

test("the digest leaves out the plan's time, its changes, and the descriptions", async () => {
  nodeReporter(database, nodeA).report();
  const plan = await planned(nodeACheckout({ '.zshrc': 'export A=1\n' }));
  const reworded: NodePlan = {
    ...plan,
    changes: [],
    plannedAt: at(99_000),
    run: plan.run.map((each) => ({ ...each, description: 'other words' })),
  };
  expect(planDigest(reworded)).toBe(planDigest(plan));
});

test('approval binds authorization even for exactly the same run', async () => {
  nodeReporter(database, nodeA).report();
  const plan = await planned(nodeACheckout({ '.profile': 'true' }));
  expect(planDigest({ ...plan, sudo: true })).not.toBe(planDigest(plan));
});
