import { join } from 'node:path';

import { newLogIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { at, nodeACheckout, nodeReporter } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { describePlan } from './node-plan.js';

let database = '';
const nodeA = nodeIdentitySchema.parse('node-a');

beforeEach(() => {
  database = join(makeScratchDirectory('hub-node-plan'), 'hub.db');
  const opened = openDatabase(database);
  nodeCredentials(opened).pair(nodeA, at(0));
  nodeReporter(opened, nodeA).report();
  opened.close();
});

const run = async (argv: string[], env: Record<string, string> = {}) => {
  const mock = mockProcess({ argv, env: { HANDSPIKE_HUB_DATABASE: database, ...env } });
  return { code: await hub.run({ process: mock }), mock };
};

test('node plan prints each change and the operations it would send, and changes nothing', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const { code, mock } = await run(['node', 'plan', 'node-a', '--fleet', checkout]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('~/.zshrc');
  expect(mock.stderr.text).toContain('Operations to send (1)');
  const opened = openDatabase(database);
  try {
    expect(opened.query('SELECT count(*) AS n FROM run').get()).toEqual({ n: 0 });
  } finally {
    opened.close();
  }
});

test('node plan writes the plan as the structured result, without operation inputs', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export SECRET_MARKER=1\n' });
  const { mock } = await run(['node', 'plan', 'node-a', '--fleet', checkout]);
  const result = JSON.parse(mock.stdout.text);
  expect(result.outcome).toBe('planned');
  expect(result.plan.run).toHaveLength(1);
  expect(mock.stdout.text).not.toContain('SECRET_MARKER');
  expect(mock.stderr.text).not.toContain('SECRET_MARKER');
});

test('node plan says when the Node matches its configuration', async () => {
  const opened = openDatabase(database);
  nodeReporter(opened, nodeA).report();
  opened.close();
  const { code, mock } = await run(['node', 'plan', 'node-a', '--fleet', nodeACheckout()]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('nothing to do');
});

test('node plan names the formula an operation is held on, with its reason', async () => {
  const opened = openDatabase(database);
  opened.close();
  const other = join(makeScratchDirectory('hub-node-plan-held'), 'hub.db');
  const second = openDatabase(other);
  nodeCredentials(second).pair(nodeA, at(0));
  nodeReporter(second, nodeA).report({ formulas: [] });
  second.close();
  const { mock } = await run(
    ['node', 'plan', 'node-a', '--fleet', nodeACheckout({ '.zshrc': 'a\n' })],
    {
      HANDSPIKE_HUB_DATABASE: other,
    },
  );
  expect(mock.stderr.text).toContain('files.file');
  expect(mock.stderr.text).toContain('Held');
});

test('node plan prints the refusal, and fails', async () => {
  const { code, mock } = await run(['node', 'plan', 'node-b', '--fleet', nodeACheckout()]);
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('node-b');
});

test('node plan without --fleet fails naming the option', async () => {
  const { code, mock } = await run(['node', 'plan', 'node-a']);
  expect(code).not.toBe(0);
  expect(mock.stderr.text).toContain('--fleet');
});

test('node plan takes the checkout from HANDSPIKE_HUB_FLEET', async () => {
  const { code } = await run(['node', 'plan', 'node-a'], {
    HANDSPIKE_HUB_FLEET: nodeACheckout(),
  });
  expect(code).toBe(0);
});

test('node plan prints the Node’s behind record, and gives it in the result', async () => {
  const opened = openDatabase(database);
  behindStore(opened).mark(nodeA, 'unreached', 'The Agent did not answer.', undefined, at(1));
  opened.close();
  const { mock } = await run([
    'node',
    'plan',
    'node-a',
    '--fleet',
    nodeACheckout({ '.zshrc': 'a\n' }),
  ]);
  expect(mock.stderr.text).toContain('node-a is behind');
  expect(mock.stderr.text).toContain('unreached');
  expect(mock.stderr.text).toContain('The Agent did not answer.');
  expect(mock.stderr.text).toContain(at(1));
  expect(JSON.parse(mock.stdout.text).behind).toMatchObject({ reason: 'unreached', since: at(1) });
});

test('node plan leaves a behind record as it was', async () => {
  const opened = openDatabase(database);
  behindStore(opened).mark(nodeA, 'held', 'Held.', undefined, at(1));
  opened.close();
  await run(['node', 'plan', 'node-a', '--fleet', nodeACheckout()]);
  const after = openDatabase(database);
  try {
    expect(behindStore(after).get(nodeA)).toMatchObject({ reason: 'held', recordedAt: at(1) });
  } finally {
    after.close();
  }
});

test('a plan whose only changes have no operation reads as nothing to do, and lists them apart', () => {
  const unmanaged = {
    action: 'unmanaged' as const,
    detail: 'not declared',
    item: '~/.profile',
    provider: 'shell',
  };
  const lines = describePlan({
    basis: { log: newLogIdentity(), sequence: 1 },
    cannotApply: [unmanaged],
    changes: [unmanaged],
    held: [],
    node: nodeA,
    plannedAt: at(0),
    run: [],
  });
  expect(lines[0]).toBe('node-a matches its configuration; there is nothing to do.');
  expect(lines).toContain('Reported, not applied (1):');
  expect(lines.join('\n')).not.toContain('change(s)');
});
