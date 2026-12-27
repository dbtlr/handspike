import { writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';

import { readInventory } from '@handspike/service/operator.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { inventoryRunner } from './inventory.js';
import { example, setup, workspace } from './loopback.fixture.js';

test('one explicit read runs the external task and the next query reuses its evidence', async () => {
  const { connect, read } = await setup();
  await connect();
  expect((await read()).latest).toBeNull();
  const result = await read(true);
  expect(result).toMatchObject({
    historical: false,
    lastComplete: { rows: [{ key: 'a', label: 'alpha' }], view: { columns: { label: 'Label' } } },
    latest: { outcome: 'complete' },
  });
  expect((await read()).lastComplete).toEqual(result.lastComplete);
});

test('a recipe edit changes the CLI result without rebuilding or attributing a local change', async () => {
  const { connect, read, source, state } = await setup();
  await connect();
  const prior = await read(true);
  writeFileSync(
    source,
    example
      .replace(
        'key:z.string(),label:z.string()',
        'key:z.string(),label:z.string(),version:z.string()',
      )
      .replace('label:groups.common.label', 'label:groups.common.label,version:"2"'),
  );
  const cached = await read();
  expect(cached.historical).toBe(true);
  expect(cached.lastComplete).toEqual(prior.lastComplete);
  const proc = mockProcess({
    argv: ['inventory', '--recipe', 'sample', '--refresh', '--state', state],
  });
  expect(await handspike.run({ process: proc }), proc.stderr.text).toBe(0);
  const entry = await read();
  expect(JSON.parse(proc.stdout.text)).toMatchObject({ entries: [entry] });
  expect(entry.lastComplete?.rows).toEqual([{ key: 'a', label: 'alpha', version: '2' }]);
  expect(entry.historical).toBe(false);
});

test('failed, partial and refused runs survive restart beside the last complete evidence', async () => {
  const { read, connect, restart, source } = await setup();
  await connect();
  const complete = await read(true);
  expect(complete.lastComplete?.rows).toHaveLength(1);
  writeFileSync(
    source,
    example.replace("coverage:'complete'", "coverage:'partial', note:'incomplete'"),
  );
  const partial = await read(true);
  expect(partial.latest?.partial).toMatchObject({
    note: 'incomplete',
    rows: [{ key: 'a', label: 'alpha' }],
  });
  await restart();
  expect(await read()).toMatchObject({
    connection: { status: 'disconnected' },
    historical: true,
    lastComplete: complete.lastComplete,
    latest: partial.latest,
  });
  const failure = await read(true);
  expect(failure.latest?.outcome).toBe('failed');
  await restart();
  expect(await read()).toMatchObject({
    lastComplete: complete.lastComplete,
    latest: failure.latest,
  });
  await connect(false);
  const refused = await read(true);
  expect(refused.latest?.outcome).toBe('refused');
  await restart();
  expect(await read()).toMatchObject({
    lastComplete: complete.lastComplete,
    latest: refused.latest,
  });
  await connect();
  writeFileSync(source, example);
  expect(await read(true)).toMatchObject({
    historical: false,
    lastComplete: { rows: [{ key: 'a', label: 'alpha' }] },
    latest: { outcome: 'complete' },
  });
});

test('cached evidence survives broken configuration or a rejected macro without evaluating the recipe on the Hub', async () => {
  const { read, connect, source, fleet, save, state, dir } = await setup();
  await connect();
  const original = await read(true);
  writeFileSync(join(fleet, 'fleet.json'), '{');
  await expect(read(true)).rejects.toThrow();
  const answer = await readInventory(state, 'sample', false);
  expect(answer.warning).toBeTruthy();
  expect(answer.entries[0]).toMatchObject({
    historical: true,
    lastComplete: original.lastComplete,
  });
  save();
  const marker = join(dir, 'executed');
  writeFileSync(
    join(fleet, 'recipes/macro.ts'),
    `export function run(){Bun.write(${JSON.stringify(marker)}, 'marker');return 1}`,
  );
  writeFileSync(source, `import {run} from './macro' with {type:'macro'};export default run()`);
  await expect(read(true)).rejects.toThrow();
  expect((await read()).lastComplete).toEqual(original.lastComplete);
  expect(await Bun.file(marker).exists()).toBe(false);
});

test('validation stays on the Node, exceptions are private and authority is local', async () => {
  const { read, connect, source, config, save } = await setup();
  await connect();
  config.nodes['node-a'].account = 'different-user';
  save();
  expect((await read(true)).latest?.outcome).toBe('refused');
  config.nodes['node-a'].account = userInfo().username;
  config.recipes.sample.groups.common.input.label = 'private-input';
  save();
  writeFileSync(source, example.replace('label:z.string()', 'label:z.number()'));
  const invalid = await read(true);
  expect(invalid.latest?.outcome).toBe('failed');
  expect(JSON.stringify(invalid)).not.toContain('private-input');
  writeFileSync(source, "export default async()=>{throw Error('private-error')}");
  const failed = await read(true);
  expect(failed.latest?.outcome).toBe('failed');
  expect(JSON.stringify(failed)).not.toContain('private-error');
  config.nodes['node-a'].account = 'root';
  save();
  await expect(read(true)).rejects.toThrow();
});

test('a paired socket receives no task without matching opt-in and a fresh heartbeat', async () => {
  const { pair, read, account, host, state, fleet, config } = await setup();
  const peer = verifiedHub(pair.origin, pair.anchor);
  async function open(grant?: string) {
    const socket = new WebSocket(`${peer.origin.replace('https:', 'wss:')}/agent/node-a`, {
      headers: { authorization: `Bearer ${pair.token}` },
      tls: peer.tls,
    });
    onTestFinished(() => socket.terminate());
    const frames: string[] = [];
    socket.addEventListener('message', (e) => frames.push(e.data));
    socket.addEventListener('open', () => {
      if (grant) {
        socket.send(JSON.stringify({ account: grant, os: host.platform }));
      }
      socket.send('heartbeat');
    });
    await expect.poll(() => frames[0]).toBe('ack');
    return { frames, socket };
  }
  async function expectRefusal(grant?: string) {
    const { frames, socket } = await open(grant);
    expect((await read(true)).latest?.outcome).toBe('refused');
    socket.send('heartbeat');
    await expect.poll(() => frames).toEqual(['ack', 'ack']);
  }
  await expectRefusal();
  await expectRefusal('other-user');
  const { frames, socket } = await open(account);
  const pending = read(true);
  await expect.poll(() => frames.length).toBe(2);
  const { id, revision } = JSON.parse(frames[1]!);
  const result = { coverage: 'complete', observedAt: new Date().toISOString(), rows: [] };
  socket.send(JSON.stringify({ id, result, revision: 'other' }));
  socket.send(JSON.stringify({ id: crypto.randomUUID(), result, revision }));
  socket.send('heartbeat');
  await expect.poll(() => frames[2]).toBe('ack');
  await open();
  expect((await pending).latest?.outcome).toBe('failed');
  writeFileSync(
    join(fleet, 'fleet.json'),
    JSON.stringify({ ...config, nodes: { 'node-b': config.nodes['node-a'] } }),
  );
  expect((await readInventory(state, 'sample', false)).entries).toMatchObject([
    {
      connection: { lastSeen: null, status: 'unpaired' },
      lastComplete: null,
      latest: null,
      node: 'node-b',
    },
  ]);
  expect((await read(true)).latest?.outcome).toBe('failed');
}, 30000);

test('the worker requires the selected OS and a matching non-root execution account', async () => {
  const { host, account } = workspace();
  expect(() => inventoryRunner(host, 'root', false)).toThrow();
  const runner = inventoryRunner(host, 'other-user', false);
  const code =
    "export default async()=>({coverage:'complete',observedAt:new Date().toISOString(),rows:[]})";
  const task = { code, groups: {}, id: crypto.randomUUID(), revision: 'one' };
  const cases = [
    { account, os: host.platform },
    { account: 'other-user', os: host.platform === 'linux' ? 'darwin' : 'linux' },
    { account: 'other-user', os: host.platform },
  ];
  await Promise.all(
    cases.map(async (authority) => {
      const reply = await runner.run({ ...task, authority }, new AbortController().signal);
      expect(JSON.parse(reply).result).toBeNull();
    }),
  );
});

test('temporary deselection hides evidence without deleting it or changing the saved targets', async () => {
  const { connect, read, restart, state, config, fleet, save } = await setup();
  await connect();
  const first = await read(true);
  expect(first.latest?.outcome).toBe('complete');
  await restart();
  const file = join(fleet, 'fleet.json');
  writeFileSync(
    file,
    JSON.stringify({
      ...config,
      recipes: { sample: { ...config.recipes.sample, on: { tagsAny: ['other'] } } },
    }),
  );
  expect((await readInventory(state, 'sample', true)).entries).toEqual([]);
  writeFileSync(file, '{');
  expect(await readInventory(state, 'sample', false)).toMatchObject({
    entries: [],
    warning: expect.any(String),
  });
  save();
  await restart();
  expect(await read()).toMatchObject({ lastComplete: first.lastComplete, latest: first.latest });
  expect(await read(true)).toMatchObject({
    historical: true,
    lastComplete: first.lastComplete,
    latest: { outcome: 'failed' },
  });
});

test('a second recipe gets a retry while a refresh is busy, without changing its evidence', async () => {
  const { connect, read, state, config, fleet, dir } = await setup();
  const marker = join(dir, 'started');
  writeFileSync(
    join(fleet, 'fleet.json'),
    JSON.stringify({ ...config, recipes: { ...config.recipes, second: config.recipes.sample } }),
  );
  writeFileSync(
    join(fleet, 'recipes/second.ts'),
    `export default async()=>{await Bun.write(${JSON.stringify(marker)},'yes'); await Bun.sleep(800); return {coverage:'complete',observedAt:new Date().toISOString(),rows:[]}}`,
  );
  await connect();
  const first = await read(true);
  const pending = readInventory(state, 'second', true);
  await expect.poll(() => Bun.file(marker).exists()).toBe(true);
  expect((await read()).latest).toEqual(first.latest);
  try {
    await expect(read(true)).rejects.toThrow(/Another refresh/);
  } finally {
    expect((await pending).entries[0]?.latest?.outcome).toBe('complete');
  }
  expect((await read()).latest).toEqual(first.latest);
});

test('a completed task publishes its result even when an optional lookup left a timer', async () => {
  const { connect, read, source } = await setup();
  writeFileSync(
    source,
    `export default async () => {
    setTimeout(() => process.exit(1), 500);
    return {coverage:'complete',observedAt:new Date().toISOString(),rows:[]};
  }`,
  );
  await connect();
  expect((await read(true)).latest?.outcome).toBe('complete');
});
