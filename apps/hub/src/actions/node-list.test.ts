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

beforeEach(() => {
  database = `${makeScratchDirectory('hub-node-list')}/hub.db`;
});

const list = async (checkout: string) => {
  const mock = mockProcess({
    argv: ['node', 'list', '--fleet', checkout, '--database', database],
  });
  const code = await hub.run({ process: mock });
  expect(code).toBe(0);
  return { lines: mock.stderr.text, nodes: JSON.parse(mock.stdout.text) };
};

test('node list shows each declared or paired identity once, including machines whose Agent has not reported', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\n',
    'fleet/hosts/node-c.yaml': 'name: node-c\nos: darwin\n',
  });
  const opened = openDatabase(database);
  const credentials = nodeCredentials(opened);
  credentials.pair(nodeIdentitySchema.parse('node-c'), at(0));
  credentials.pair(nodeIdentitySchema.parse('node-b'), at(1));
  opened.close();

  const { lines, nodes } = await list(checkout);
  expect(nodes).toEqual([
    { behind: false, declared: true, lastReportAt: null, node: 'node-a', pairing: 'unpaired' },
    { behind: false, declared: false, lastReportAt: null, node: 'node-b', pairing: 'paired' },
    { behind: false, declared: true, lastReportAt: null, node: 'node-c', pairing: 'paired' },
  ]);
  expect(lines).toContain('node-a: declared, unpaired; no report; not behind');
  expect(lines).toContain('node-b: not declared, paired; no report; not behind');
});

test('node list shows the last report the Hub heard and the behind mark without calling the Agent', async () => {
  let calls = 0;
  const agent = Bun.serve({
    fetch: () => {
      calls += 1;
      return new Response(null, { status: 503 });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const opened = openDatabase(database);
    const node = nodeIdentitySchema.parse('node-a');
    nodeCredentials(opened).pair(node, at(0), agent.url.origin);
    let now = at(1);
    const reporter = nodeReporter(opened, node, () => now);
    reporter.report();
    now = at(2);
    reporter.report(); // A check-in with no new log entries.
    behindStore(opened).mark(node, 'unreached', 'The Agent did not answer.', undefined, at(3));
    opened.close();

    const { lines, nodes } = await list(nodeACheckout());
    expect(calls).toBe(0);
    expect(nodes).toEqual([
      { behind: true, declared: true, lastReportAt: at(2), node: 'node-a', pairing: 'paired' },
    ]);
    expect(lines).toContain(`node-a: declared, paired; last report at ${at(2)}; behind.`);
  } finally {
    await agent.stop(true);
  }
});

test('node list distinguishes revocation from never pairing and keeps the last report', async () => {
  const opened = openDatabase(database);
  const node = nodeIdentitySchema.parse('node-b');
  const credentials = nodeCredentials(opened);
  credentials.pair(node, at(0));
  nodeReporter(opened, node, () => at(1)).report();
  credentials.revoke(node, at(2));
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toEqual([
    { behind: false, declared: true, lastReportAt: null, node: 'node-a', pairing: 'unpaired' },
    { behind: false, declared: false, lastReportAt: at(1), node: 'node-b', pairing: 'revoked' },
  ]);
  expect(lines).toContain(`node-b: not declared, revoked; last report at ${at(1)}; not behind.`);
});

test('node list succeeds with an empty Fleet configuration and no pairings', async () => {
  const checkout = writeCheckout({ 'fleet/hosts/.keep': '' });
  openDatabase(database).close();
  const mock = mockProcess({
    argv: ['node', 'list'],
    env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_FLEET: checkout },
  });
  expect(await hub.run({ process: mock })).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toEqual([]);
  expect(mock.stderr.text).toContain('No identities declared or paired.');
});

test('node list requires the Fleet checkout rather than silently omitting declarations', async () => {
  openDatabase(database).close();
  const mock = mockProcess({ argv: ['node', 'list', '--database', database] });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stdout.text).toBe('');
  expect(mock.stderr.text).toContain(
    'Give --fleet (or HANDSPIKE_HUB_FLEET) the folder that holds fleet/hosts.',
  );
});
