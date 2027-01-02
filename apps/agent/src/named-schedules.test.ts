// A schedule that names its Nodes: what it covers, and how dropping a Node ends its authority there.
import { heartbeatMs } from '@handspike/api/connection.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import type { Run } from '@handspike/api/tasks.js';
import { cancelWork, runTask } from '@handspike/service/operator.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { connectAgent } from './connection.js';
import { inventoryRunner } from './inventory.js';
import { taskSetup } from './loopback.fixture.js';

/** `node-a` has an Agent when a test connects it. `node-b` is a target that is always away. */
async function twoNodes() {
  const w = await taskSetup();
  Object.assign(w.config.nodes, {
    'node-b': { account: w.account, os: w.host.platform, tags: [] },
  });
  /** Name these Nodes, or write a schedule without a list. */
  const name = (nodes?: string[], input: object = {}) =>
    w.schedule({
      often: { every: '30m', run: { input, task: 'act' }, ...(nodes ? { on: { nodes } } : {}) },
    });
  const runs = async () => (await w.entries()).filter((e): e is Run => e.kind === 'run');
  /** The outcome of every run, by due time and Node. */
  const shown = async () =>
    (await runs()).map(({ node, outcome, trigger }) => {
      const due = trigger.kind === 'schedule' ? trigger.due.slice(11, 16) : 'request';
      return `${due} ${node} ${outcome}`;
    });
  return { ...w, name, runs, shown };
}
const first = '2027-01-10T12:05:00Z';
const due = '2027-01-10T12:30:01Z';
const reason = 'The schedule does not name this Node.';

test('a schedule with a list covers the targets that it names, and a request covers all', async () => {
  const w = await twoNodes();
  w.name(['node-a']);
  await w.checkAt(first);
  await w.connect(true, true, true);
  await w.checkAt(due);
  await w.settled(1);
  expect(await w.shown()).toEqual(['12:30 node-a verified']);
  await runTask(w.state, 'sample', { input: {}, preview: false, task: 'act' });
  expect((await w.shown()).slice(1).toSorted()).toEqual([
    'request node-a verified',
    'request node-b owed',
  ]);
  // The list never widens what the recipe targets, and a run for no Node leaves no entry.
  Object.assign(w.config.recipes.sample, { on: { nodes: ['node-b'] } });
  w.save();
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.idle();
  expect(await w.shown()).toHaveLength(3);
});

test('a Node dropped while it is away loses its run for good, and nothing else changes', async () => {
  const w = await twoNodes();
  w.name(['node-a', 'node-b']);
  await w.checkAt(first);
  await w.checkAt(due);
  await expect.poll(w.shown).toEqual(['12:30 node-a owed', '12:30 node-b owed']);
  await w.idle();
  w.name(['node-b']);
  await w.checkAt('2027-01-10T12:31:00Z');
  expect(await w.runs()).toMatchObject([
    { finishedAt: '2027-01-10T12:31:00.000Z', node: 'node-a', outcome: 'skipped', reason },
    { node: 'node-b', outcome: 'owed' },
  ]);
  w.name(['node-a', 'node-b']);
  await w.checkAt('2027-01-10T12:32:00Z');
  await w.connect(true, true, true);
  await w.sweep();
  expect(w.log()).toEqual([]);
  // The edits did not start the schedule again, so its next time is still 13:00.
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect
    .poll(w.shown)
    .toEqual([
      '12:30 node-a skipped',
      '12:30 node-b missed',
      '13:00 node-a verified',
      '13:00 node-b owed',
    ]);
  expect((await w.entries()).filter((e) => e.kind === 'schedule')).toEqual([]);
});

test('a list added to a schedule without one, or edited while the Hub is stopped, counts too', async () => {
  const w = await twoNodes();
  w.name();
  await w.checkAt(first);
  await w.checkAt(due);
  await expect.poll(w.shown).toEqual(['12:30 node-a owed', '12:30 node-b owed']);
  await w.idle();
  w.name(['node-b']);
  await w.restart();
  await w.checkAt('2027-01-10T12:31:00Z');
  expect(await w.shown()).toEqual(['12:30 node-a skipped', '12:30 node-b owed']);
});

test('a Node dropped between two actions gets no more, and the one sent is still recorded', async () => {
  const w = await twoNodes();
  w.name(['node-a']);
  await w.checkAt(first);
  await w.connect(true, true, true);
  w.script('a wait', 'b verified');
  await w.checkAt(due);
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  w.name(['node-b']);
  await w.checkAt('2027-01-10T12:31:00Z');
  // It waits for the result of the action, also when the Hub looks again or an operator cancels.
  expect(await w.runs()).toMatchObject([
    { outcome: 'owed', reason: expect.stringContaining(reason) },
  ]);
  const { id } = (await w.runs())[0]!;
  await cancelWork(w.state, 'sample', { id });
  await w.checkAt('2027-01-10T12:32:00Z');
  expect((await w.runs())[0]!.reason).toContain('Cancelled by an operator.');
  w.go();
  await w.settled(1);
  expect(await w.runs()).toMatchObject([
    {
      outcome: 'cancelled',
      steps: [
        { key: 'a', outcome: 'verified' },
        { key: 'b', outcome: 'unattempted' },
      ],
    },
  ]);
  expect(w.log()).toEqual(['plan false', 'go a {}']);
});

test('a recipe that requires the name refuses a schedule that lost its list, at once or midway', async () => {
  const w = await twoNodes();
  Object.assign(w.config.recipes.sample, { on: { nodes: ['node-a'] } });
  w.name(['node-a'], { named: true });
  await w.checkAt(first);
  await w.connect(true, true, true);
  w.script('a wait', 'b verified');
  await w.checkAt(due);
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  w.name(undefined, { named: true });
  w.go();
  await w.settled(1);
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(2);
  expect(await w.runs()).toMatchObject([
    {
      outcome: 'partial',
      steps: [
        { key: 'a', outcome: 'verified' },
        { key: 'b', outcome: 'failed', reasonForOutcome: 'Name this Node.' },
      ],
    },
    { outcome: 'refused', reason: 'Name this Node.', steps: [] },
  ]);
  expect(w.log()).toEqual(['plan false', 'go a {}', 'plan false']);
});

test('a run that waited takes the list as it stands when its turn comes', async () => {
  const w = await twoNodes();
  w.name(['node-b']);
  await w.checkAt(first);
  await w.connect(true, true, true);
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  await w.checkAt(due);
  w.name(['node-a']);
  w.go();
  await mine;
  await expect.poll(async () => (await w.shown()).at(-1)).toBe('12:30 node-a verified');
  expect((await w.shown()).filter((run) => run.startsWith('12:30'))).toHaveLength(1);
});

test('a recipe that stops targeting a named Node for a while does not withdraw its run', async () => {
  const w = await twoNodes();
  w.name(['node-a']);
  await w.checkAt(first);
  await w.checkAt(due);
  await expect.poll(w.shown).toEqual(['12:30 node-a owed']);
  Object.assign(w.config.recipes.sample, { on: { nodes: ['node-b'] } });
  w.save();
  await w.checkAt('2027-01-10T12:31:00Z');
  await w.sweep();
  expect(await w.shown()).toEqual(['12:30 node-a owed']);
  Object.assign(w.config.recipes.sample, { on: undefined });
  w.save();
  await w.connect(true, true, true);
  await expect.poll(w.shown).toEqual(['12:30 node-a verified']);
});

test('only a schedule with a list tells the Agent more than an older one knows', async () => {
  const w = await twoNodes();
  const inner = inventoryRunner(w.host, w.account, false, true, true);
  const fields = new Set<string>();
  const control = new AbortController();
  onTestFinished(() => control.abort());
  const run: typeof inner.run = async (raw, ...signals) => {
    for (const key of Object.keys((raw as { task?: object }).task ?? {})) {
      fields.add(key);
    }
    return inner.run(raw, ...signals);
  };
  connectAgent(w.pair, control.signal, () => {}, { ...inner, run });
  w.name();
  await w.checkAt(first);
  await w.checkAt(due);
  await expect.poll(async () => (await w.shown())[0], { timeout: 5000 }).toContain('verified');
  expect([...fields]).toContain('schedule');
  expect([...fields]).not.toContain('scheduleNamesNode');
  w.name(['node-a']);
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect.poll(async () => (await w.shown()).at(-1)).toBe('13:00 node-a verified');
  expect([...fields]).toContain('scheduleNamesNode');
});

/** An older Agent accepts ordinary work but never answers a task with the new field. */
async function olderAgent(w: Awaited<ReturnType<typeof twoNodes>>, header?: string) {
  const { pair } = w;
  const peer = verifiedHub(pair.origin, pair.anchor);
  const socket = new WebSocket(`${peer.origin.replace('https:', 'wss:')}/agent/node-a`, {
    headers: {
      authorization: `Bearer ${pair.token}`,
      ...(header === undefined ? {} : { 'Handspike-Named-Schedules': header }),
    },
    tls: peer.tls,
  });
  const runner = inventoryRunner(w.host, w.account, false, true, true);
  const control = new AbortController();
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send('heartbeat');
    }
  }, heartbeatMs);
  socket.addEventListener('close', () => clearInterval(heartbeat));
  onTestFinished(() => {
    clearInterval(heartbeat);
    control.abort();
    socket.terminate();
  });
  const ready = Promise.withResolvers<void>();
  const unreadable: string[] = [];
  const collected: string[] = [];
  socket.addEventListener('open', () => {
    socket.send(JSON.stringify(runner.permit));
    socket.send('heartbeat');
  });
  socket.addEventListener('message', async ({ data }) => {
    if (data === 'ack') {
      ready.resolve();
      return;
    }
    const request = JSON.parse(data) as InventoryCommand | { collect: string };
    if ('collect' in request) {
      collected.push(request.collect);
    } else if (request.task?.scheduleNamesNode) {
      unreadable.push(request.task.name);
      return;
    }
    socket.send(await runner.run(request, control.signal));
  });
  await ready.promise;
  return { collected, unreadable };
}

test.each([undefined, '2', '1, 1'])(
  'announcement %s leaves the connection usable but refuses named runs',
  async (header) => {
    const w = await twoNodes();
    Object.assign(w.config.recipes.sample, { on: { nodes: ['node-a'] } });
    w.name(['node-a']);
    await w.checkAt(first);
    const { unreadable } = await olderAgent(w, header);
    await w.checkAt(due);
    await expect.poll(async () => (await w.runs())[0]?.outcome).toBe('refused');
    expect((await w.runs())[0]?.reason).toContain('Update the Agent');
    await w.idle();
    expect((await w.read()).latest?.outcome).toBe('complete');
    expect((await w.run()).outcome).toBe('verified');
    expect(unreadable).toEqual([]);
  },
);

test('adding a list between actions preserves the first result and never sends the second', async () => {
  const w = await twoNodes();
  Object.assign(w.config.recipes.sample, { on: { nodes: ['node-a'] } });
  w.name();
  w.script('a wait', 'b verified');
  await w.checkAt(first);
  const { unreadable } = await olderAgent(w);
  await w.checkAt(due);
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  w.name(['node-a']);
  w.go();
  await w.settled(1);
  expect(unreadable).toEqual([]);
  expect(await w.runs()).toMatchObject([
    {
      outcome: 'partial',
      reason: expect.stringContaining('Update the Agent'),
      steps: [
        { key: 'a', outcome: 'verified' },
        { key: 'b', outcome: 'unattempted' },
      ],
    },
  ]);
  expect(w.log()).toEqual(['plan false', 'go a {}']);
});

test('a replacement connection collects a lost action before refusing the remaining named work', async () => {
  const w = await twoNodes();
  w.name(['node-a']);
  w.script('a wait', 'b verified');
  await w.checkAt(first);
  await w.connect(true, true, true);
  await w.checkAt(due);
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  await w.disconnect();
  const { collected, unreadable } = await olderAgent(w);
  await w.settled(1);
  expect(collected).toHaveLength(1);
  expect(unreadable).toEqual([]);
  expect(await w.runs()).toMatchObject([
    {
      outcome: 'uncertain',
      reason: expect.stringContaining('Update the Agent'),
      steps: [
        { key: 'a', outcome: 'uncertain' },
        { key: 'b', outcome: 'unattempted' },
      ],
    },
  ]);
  expect(w.log()).toEqual(['plan false', 'go a {}']);
});
