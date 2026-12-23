import { credentialHash, newCredential } from '@handspike/api/credential.js';
import {
  newAttemptIdentity,
  newInstanceIdentity,
  newRunIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { at, nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { agentConnections } from '../database/agent-connections.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { advanceBarrier, networkHold as holdOf } from '../database/network-hold.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { runStore } from '../database/runs.js';
import { updateStore } from '../database/updates.js';

let database = '';

const identity = (name: string) => nodeIdentitySchema.parse(name);

// A row of an identity the Hub holds nothing under, which each test changes where it differs.
const unpaired = {
  behind: false,
  lastReportAt: null,
  networkHold: null,
  pendingRequest: false,
  state: 'unpaired',
  update: null,
} as const;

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
  pairForTest(opened, nodeIdentitySchema.parse('node-c'), at(0));
  pairForTest(opened, nodeIdentitySchema.parse('node-b'), at(1));
  opened.close();

  const { lines, nodes } = await list(checkout);
  expect(nodes).toEqual([
    { ...unpaired, declared: true, node: 'node-a' },
    { ...unpaired, declared: false, node: 'node-b', state: 'paired' },
    { ...unpaired, declared: true, node: 'node-c', state: 'paired' },
  ]);
  expect(lines).toContain('node-a: declared, unpaired; no report; not behind');
  expect(lines).toContain('node-b: not declared, paired; no report; not behind');
});

test('node list shows the last report the Hub heard and the behind mark', async () => {
  const opened = openDatabase(database);
  const node = nodeIdentitySchema.parse('node-a');
  pairForTest(opened, node, at(0));
  let now = at(1);
  const reporter = nodeReporter(opened, node, () => now);
  reporter.report();
  now = at(2);
  reporter.report(); // A check-in with no new log entries.
  behindStore(opened).mark(node, 'unreached', 'The Agent did not answer.', undefined, at(3));
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toEqual([
    {
      ...unpaired,
      behind: true,
      declared: true,
      lastReportAt: at(2),
      node: 'node-a',
      state: 'reported',
    },
  ]);
  expect(lines).toContain(`node-a: declared, reported; last report at ${at(2)}; behind.`);
});

test('node list shows a network hold on a Node that is not behind, and what clears it', async () => {
  const opened = openDatabase(database);
  const node = identity('node-a');
  pairForTest(opened, node, at(0));
  const run = newRunIdentity();
  const networkHold = { operation: 'scripts.step:route', run };
  nodeReporter(opened, node, () => at(1)).report({ networkHold });
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toMatchObject([{ behind: false, networkHold }]);
  expect(lines).toMatch(
    /not behind\. Network hold for scripts\.step:route\. .*handspike-hub node verify-network node-a/u,
  );
});

test('node list shows the hold of a Node that is to be paired again', async () => {
  const opened = openDatabase(database);
  const node = identity('node-a');
  pairForTest(opened, node, at(0));
  const networkHold = { operation: 'scripts.step:route', run: newRunIdentity() };
  nodeReporter(opened, node, () => at(1)).report({ networkHold });
  hubCredentials(opened).remove(node);
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toMatchObject([{ networkHold, state: 'pair-again', update: null }]);
  expect(lines).toMatch(/to pair again;.* Network hold for scripts\.step:route\./u);
});

test('node list advises a repair only if a network change does not finish by itself, until it failed', async () => {
  const opened = openDatabase(database);
  const node = identity('node-a');
  pairForTest(opened, node, at(0));
  const reporter = nodeReporter(opened, node, () => at(1));
  reporter.report();
  const run = newRunIdentity();
  const operation = 'scripts.step:route';
  const change = {
    attended: true,
    barrier: true,
    formula: 'scripts.step',
    formulaVersion: 1,
    id: operation,
    inputs: {},
    network: 'agent' as const,
    requires: [],
  };
  runStore(opened).recordPending(node, run, reporter.log, [change], at(1));
  reporter.report({
    extra: [
      { kind: 'run', payload: { event: 'accepted', operations: [operation], run } },
      { kind: 'operation', payload: { operation, run, status: 'working' } },
      { kind: 'run', payload: { event: 'network', operation, phase: 'changing', run } },
    ],
  });
  const conditional =
    /If this does not finish by itself: Repair or revert .*verify-network node-a/u;
  for (const phase of ['changing', 'checking', 'verifying', 'passed'] as const) {
    if (phase !== 'changing') {
      advanceBarrier(opened, holdOf(opened, node)!, phase, `Now ${phase}.`, at(2));
    }
    expect(holdOf(opened, node)).toMatchObject({ phase });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one phase follows another.
    expect((await list(nodeACheckout())).nodes[0].networkHold.detail, phase).toMatch(conditional);
  }
  advanceBarrier(opened, holdOf(opened, node)!, 'failed', 'It failed.', at(3));
  opened.close();
  const { nodes } = await list(nodeACheckout());
  expect(nodes[0].networkHold.detail).toMatch(
    /^It failed\. Repair or revert .*verify-network node-a/u,
  );
});

test('node list distinguishes revocation from never pairing and keeps the last report', async () => {
  const opened = openDatabase(database);
  const node = nodeIdentitySchema.parse('node-b');
  const credentials = nodeCredentials(opened);
  pairForTest(opened, node, at(0));
  nodeReporter(opened, node, () => at(1)).report();
  credentials.revoke(node, at(2));
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toEqual([
    { ...unpaired, declared: true, node: 'node-a' },
    { ...unpaired, declared: false, lastReportAt: at(1), node: 'node-b', state: 'revoked' },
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

test('node list tells pending, paired, reported, ready, to pair again, and revoked apart, and marks a pending pairing request', async () => {
  const opened = openDatabase(database);
  const credentials = nodeCredentials(opened);
  const now = new Date().toISOString();
  for (const name of ['node-b', 'node-c', 'node-d', 'node-e', 'node-f']) {
    pairForTest(opened, identity(name), at(0));
  }
  nodeReporter(opened, identity('node-c'), () => at(1)).report();
  // A Node is ready only once it has also reported under its pairing.
  nodeReporter(opened, identity('node-d'), () => at(1)).report();
  const connections = agentConnections(opened);
  connections.opened('00000000-0000-4000-8000-000000000001', identity('node-d'), at(1));
  connections.ready('00000000-0000-4000-8000-000000000001', at(1));
  hubCredentials(opened).remove(identity('node-e'));
  credentials.revoke(identity('node-f'), at(2));
  const requests = pairingRequests(opened);
  for (const name of ['node-a', 'node-b']) {
    requests.post(
      {
        agent_credential_sha256: credentialHash(newCredential('agent')),
        cli_credential_sha256: credentialHash(newCredential('cli')),
        node: identity(name),
        signature: credentialHash(newCredential('cli')),
      },
      now,
    );
  }
  opened.close();

  const { lines, nodes } = await list(writeCheckout({ 'fleet/hosts/.keep': '' }));
  expect(
    (nodes as { node: string; state: string; pendingRequest: boolean }[]).map(
      ({ node: name, pendingRequest, state }) => ({ name, pendingRequest, state }),
    ),
  ).toEqual([
    { name: 'node-a', pendingRequest: true, state: 'pending' },
    { name: 'node-b', pendingRequest: true, state: 'paired' },
    { name: 'node-c', pendingRequest: false, state: 'reported' },
    { name: 'node-d', pendingRequest: false, state: 'ready' },
    { name: 'node-e', pendingRequest: false, state: 'pair-again' },
    { name: 'node-f', pendingRequest: false, state: 'revoked' },
  ]);
  expect(lines).toContain('node-a: not declared, pending, a pairing request is pending; no report');
  expect(lines).toContain('node-e: not declared, to pair again; no report');
});

test('a report heard before the Node was paired again leaves it paired, not reported', async () => {
  const opened = openDatabase(database);
  const node = nodeIdentitySchema.parse('node-a');
  pairForTest(opened, node, at(0));
  nodeReporter(opened, node, () => at(1)).report();
  pairForTest(opened, node, at(2));
  opened.close();
  const { nodes } = await list(nodeACheckout());
  expect(nodes).toEqual([
    { ...unpaired, declared: true, lastReportAt: at(1), node: 'node-a', state: 'paired' },
  ]);
});

test('node list marks a Node whose Agent never came back from an update, and tells it from one that is away', async () => {
  const opened = openDatabase(database);
  const updates = updateStore(opened);
  for (const name of ['node-a', 'node-b', 'node-c']) {
    pairForTest(opened, identity(name), at(0));
    const attempt = newAttemptIdentity();
    updates.startStep(identity(name), '0.5.2', 1, attempt, 'schedule', at(1));
    if (name === 'node-a') {
      updates.recordAccepted(attempt, newInstanceIdentity(), at(2));
      updates.endStep(identity(name), 'failed', 'No report came.', 'operator', at(3));
    } else {
      updates.endStep(identity(name), 'unreached', 'No connection.', 'offline', at(3));
    }
  }
  nodeCredentials(opened).revoke(identity('node-c'), at(4));
  opened.close();

  const { lines, nodes } = await list(nodeACheckout());
  expect(nodes).toMatchObject([
    { node: 'node-a', update: { state: 'operator' } },
    { node: 'node-b', update: { state: 'offline' } },
    { node: 'node-c', update: null },
  ]);
  const [nodeA, nodeB] = lines.split('\n');
  expect(nodeA).toMatch(/Needs the operator\..*asleep.*keep the Agent's state folder/u);
  expect(nodeB).toMatch(/The Agent is offline.*will retry/u);
  expect(nodeB).not.toContain('Needs the operator');
});
