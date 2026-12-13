import { join } from 'node:path';

import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';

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

test('node plan --sudo previews an authorized run without changing the Node', async () => {
  const opened = openDatabase(database);
  nodeReporter(opened, nodeA).report({ formulas: [{ name: 'scripts.step', version: 1 }] });
  opened.close();
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'layers/base/scripts.yaml': "setup: {check: 'true', apply: 'true', elevation: root}",
  });
  const args = ['node', 'plan', 'node-a', '--fleet', checkout];
  const ordinary = JSON.parse((await run(args)).mock.stdout.text);
  expect(ordinary.plan.held).toMatchObject([{ id: 'scripts.step:setup' }]);
  const { code, mock } = await run([...args, '--sudo']);
  expect(code, mock.stderr.text).toBe(0);
  const preview = JSON.parse(mock.stdout.text);
  expect(preview.plan).toMatchObject({
    held: [],
    run: [{ operation: { id: 'scripts.step:setup' } }],
    sudo: true,
  });
  expect(preview.digest).not.toBe(ordinary.digest);
  const after = openDatabase(database);
  try {
    expect(behindStore(after).get(nodeA)).toBeUndefined();
    expect(after.query('SELECT count(*) AS n FROM run').get()).toEqual({ n: 0 });
  } finally {
    after.close();
  }
});
