import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  request,
  readStatus,
  readInventory,
  planChanges,
  applyPlan,
  readHistory,
} from '@handspike/service/operator.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { connectAgent } from './connection.js';
import { inventoryRunner } from './inventory.js';

function workspace() {
  const handle = processHandle();
  const account = userInfo().username;
  const dir = makeScratchDirectory('fleet');
  const state = join(dir, 'hub');
  const fleet = join(dir, 'fleet');
  const source = join(fleet, 'recipes/sample.ts');
  mkdirSync(join(fleet, 'recipes'), { recursive: true });
  mkdirSync(join(fleet, 'node_modules/@handspike'), { recursive: true });
  symlinkSync(
    resolve(import.meta.dirname, '../../../packages/api'),
    join(fleet, 'node_modules/@handspike/api'),
  );
  symlinkSync(resolve(import.meta.dirname, '../node_modules/zod'), join(fleet, 'node_modules/zod'));
  const config = {
    nodes: { 'node-a': { account, os: handle.platform, tags: ['dev'] } },
    recipes: { sample: { groups: { common: { input: { label: 'alpha' } } } } },
  };
  const save = () => writeFileSync(join(fleet, 'fleet.json'), JSON.stringify(config));
  save();
  const host: Pick<Host, 'program' | 'spawn' | 'platform'> = {
    platform: handle.platform,
    program: handle.program,
    spawn: (name, args, options) => {
      if (name === '/usr/bin/sudo') {
        throw new Error('no real sudo in tests');
      }
      return handle.spawn(name, args, {
        ...options,
        cwd: options?.cwd ?? dir,
        env: options?.env ?? {},
      });
    },
  };
  return { account, config, dir, fleet, host, save, source, state };
}
const example = `
import {defineInventory} from '@handspike/api/recipe.js'
import {z} from 'zod'
export default defineInventory({
 input:z.strictObject({label:z.string()}),
 row:z.strictObject({key:z.string(),label:z.string()}),
 view:{id:'key',columns:{label:'Label'}},
 run: async groups=>({coverage:'complete',observedAt:new Date().toISOString(),rows:[{key:'a', label:groups.common.label}]})
})`;

async function setup() {
  const w = workspace();
  writeFileSync(w.source, example);
  const { state, fleet, account, host } = w;
  const start = (listen: string) => startHub(state, listen, runOpenssl, () => {}, { fleet, host });
  let hub = await start('127.0.0.1:0');
  const listen = new URL(hub.origin).host;
  let control = new AbortController();
  onTestFinished(async () => {
    control.abort();
    await hub.stop();
  });
  await request(state, 'node-a');
  const file = join(state, 'pairings/node-a.json');
  const pair = pairing.parse(JSON.parse(readFileSync(file, 'utf8')));
  const connect = async (optIn = true, allowApply = false) => {
    control.abort();
    control = new AbortController();
    connectAgent(
      pair,
      control.signal,
      () => {},
      optIn ? inventoryRunner(host, account, false, allowApply) : undefined,
    );
    await expect.poll(async () => (await readStatus(state))[0]?.status).toBe('connected');
  };
  const restart = async () => {
    control.abort();
    await hub.stop();
    hub = await start(listen);
  };
  const read = async (refresh = false) =>
    (await readInventory(state, 'sample', refresh)).entries[0]!;
  return { ...w, connect, pair, read, restart };
}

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

async function changeSetup() {
  const w = await setup();
  const marker = join(w.dir, 'local');
  const source = `${example}
import {defineChanges} from '@handspike/api/recipe.js'
const path=${JSON.stringify(marker)}
export const changes=defineChanges({
 input:z.strictObject({label:z.string()}), state:z.string(),
 async plan({groups,managed,handBack}){
   const before=await Bun.file(path).exists()?await Bun.file(path).text():null
   const action=groups.common?(managed.a?'': 'claim'):(handBack?'release':'remove')
   return [{key:'a',action:action||null,before,reason:groups.common?.label??'withdrawn'}]
 },
 async apply(step){
   await Bun.write(path,step.action)
   return {outcome:'verified',state:step.action==='claim'?'owned':null,after:step.action}
 }
})`;
  writeFileSync(w.source, source);
  const preview = async (handBack = false) =>
    (await planChanges(w.state, 'sample', 'node-a', handBack)).entries[0]!;
  const apply = (id: string | null) => {
    if (!id) {
      throw new Error('Expected a plan ID');
    }
    return applyPlan(w.state, 'sample', id);
  };
  const history = () => readHistory(w.state, 'sample');
  return { ...w, apply, history, marker, preview, sourceText: source };
}

test('a plan belongs to one opted-in installation, persists across restart and is single use', async () => {
  const w = await changeSetup();
  await w.connect();
  expect(await w.preview()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('--allow-apply'),
    steps: [{ action: 'claim' }],
  });
  await w.restart();
  await w.connect(true, true);
  const old = await w.preview();
  const current = await w.preview();
  await expect(w.apply(old.planId)).rejects.toThrow();
  await w.restart();
  await w.connect(true, true);
  const result = await w.apply(current.planId);
  expect(result).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'claim', after: 'claim', before: null, key: 'a' }],
  });
  await expect(w.apply(current.planId)).rejects.toThrow();
  expect(await w.preview()).toMatchObject({ planId: null, steps: [{ action: null }] });
  expect((await w.history()).entries.filter((e) => e.kind === 'apply')).toEqual([result]);
  w.config.nodes['node-a'].account = 'other-user';
  w.save();
  expect(await w.preview()).toMatchObject({
    planId: null,
    reason: expect.stringMatching(/account/),
  });
  writeFileSync(join(w.fleet, 'fleet.json'), JSON.stringify({ ...w.config, nodes: {} }));
  expect(await w.preview()).toMatchObject({ account: w.account, planId: null, revision: null });
}, 30000);

test('apply refuses changed inputs, code, local observations and revoked permission before writing', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  const first = await w.preview();
  w.config.recipes.sample.groups.common.input.label = 'beta';
  w.save();
  expect((await w.apply(first.planId)).outcome).toBe('stale');
  const second = await w.preview();
  writeFileSync(w.source, w.sourceText.replace("'claim'", "'modify'"));
  expect((await w.apply(second.planId)).outcome).toBe('stale');
  const third = await w.preview();
  writeFileSync(w.marker, 'local');
  expect((await w.apply(third.planId)).outcome).toBe('stale');
  const fourth = await w.preview();
  await w.restart();
  await w.connect();
  expect((await w.apply(fourth.planId)).outcome).toBe('refused');
  expect(readFileSync(w.marker, 'utf8')).toBe('local');
}, 30000);

test('withdrawal reuses verified ownership and honors a Node-specific handback', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  await w.apply((await w.preview()).planId);
  writeFileSync(
    join(w.fleet, 'fleet.json'),
    JSON.stringify({
      ...w.config,
      recipes: { sample: { ...w.config.recipes.sample, on: { tagsAny: ['other'] } } },
    }),
  );
  expect(await w.preview()).toMatchObject({ steps: [{ action: 'remove' }], withdrawal: true });
  const back = await w.preview(true);
  expect(back).toMatchObject({ handBack: true, steps: [{ action: 'release' }], withdrawal: true });
  expect((await w.apply(back.planId)).outcome).toBe('verified');
  expect((await planChanges(w.state, 'sample')).entries).toEqual([]);
}, 30000);

test('the local runner will not execute an apply frame on inventory-only permission', async () => {
  const { account, host, dir } = workspace();
  const runner = inventoryRunner(host, account, false);
  const path = join(dir, 'called');
  const code = `export async function changes(){await Bun.write(${JSON.stringify(path)},'called');return {kind:'stale'}}`;
  const task = {
    authority: { account, os: host.platform },
    change: { handBack: false, managed: {}, reviewed: [] },
    code,
    groups: {},
    id: crypto.randomUUID(),
    revision: 'one',
  };
  expect(JSON.parse(await runner.run(task, new AbortController().signal)).result).toBeNull();
  expect(await Bun.file(path).exists()).toBe(false);
});

test('the CLI issues a plan and returns the exact saved attempt through history', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  async function cli(name: string, ...args: string[]) {
    const proc = mockProcess({ argv: [name, '--recipe', 'sample', '--state', w.state, ...args] });
    expect(await handspike.run({ process: proc }), proc.stderr.text).toBe(0);
    return JSON.parse(proc.stdout.text);
  }
  const preview = await cli('plan', '--node', 'node-a');
  const result = await cli('apply', '--plan', preview.entries[0].planId);
  expect(result.outcome).toBe('verified');
  expect(await cli('history')).toEqual({ entries: [preview.entries[0], result], recipe: 'sample' });
});

test('loss of a reply leaves an uncertain attempt and a spent ID after Hub restart', async () => {
  const w = await changeSetup();
  writeFileSync(
    w.source,
    w.sourceText.replace('return {outcome:', 'await Bun.sleep(10000);return {outcome:'),
  );
  await w.connect(true, true);
  const entry = await w.preview();
  const pending = Promise.allSettled([w.apply(entry.planId)]);
  await expect.poll(() => Bun.file(w.marker).exists(), { timeout: 5000 }).toBe(true);
  await w.restart();
  await pending;
  expect((await w.history()).entries.at(-1)).toMatchObject({
    kind: 'apply',
    outcome: 'uncertain',
    steps: [{ outcome: 'uncertain' }],
  });
  await expect(w.apply(entry.planId)).rejects.toThrow();
  await w.connect(true, true);
  expect(await w.preview()).toMatchObject({ steps: [{ action: 'claim', before: 'claim' }] });
}, 30000);

test('a refused step keeps earlier verification, skips later work and remains in the next preview', async () => {
  const w = await changeSetup();
  writeFileSync(
    w.source,
    `
 import {defineChanges} from '@handspike/api/recipe.js'
 import {z} from 'zod'
 export const changes=defineChanges({
   input:z.object({label:z.string()}),state:z.string(),
   async plan({managed}){
     return ['one','two','three'].map(key=>({key,action:managed[key]?null:'claim',before:null,reason:'tools'}))
   },
   async apply({key}){
     if(key==='two')return {outcome:'failed',reason:'Refused'}
     return {outcome:'verified',state:'owned',after:'present'}
   }
 })`,
  );
  await w.connect(true, true);
  const first = await w.preview();
  const result = await w.apply(first.planId);
  expect(result).toMatchObject({
    outcome: 'partial',
    steps: [
      { after: 'present', key: 'one', outcome: 'verified' },
      { key: 'two', outcome: 'failed', reasonForOutcome: 'Refused' },
      { key: 'three', outcome: 'unattempted' },
    ],
  });
  await w.restart();
  expect((await w.history()).entries.at(-1)).toEqual(result);
  await w.connect(true, true);
  expect(await w.preview()).toMatchObject({
    steps: [{ action: null }, { action: 'claim' }, { action: 'claim' }],
  });
}, 30000);

test('missing recipe or invalid configuration cannot dispatch a reviewed action', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  const before = await w.preview();
  writeFileSync(w.source, 'export const =');
  expect((await w.apply(before.planId)).outcome).toBe('stale');
  writeFileSync(w.source, w.sourceText);
  const fresh = await w.preview();
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  expect((await w.apply(fresh.planId)).outcome).toBe('stale');
  expect(await Bun.file(w.marker).exists()).toBe(false);
  expect((await w.history()).entries.at(-1)).toMatchObject({ outcome: 'stale' });
}, 30000);

test('withdrawal still validates all recipe inputs and binds them to a reviewed ID', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  await w.apply((await w.preview()).planId);
  const file = join(w.fleet, 'fleet.json');
  const write = (label: unknown, withdrawal: boolean) => {
    const group = { input: { label }, on: { tagsAny: ['other'] } };
    const sample = { groups: { common: group }, on: { tagsAny: [withdrawal ? 'other' : 'dev'] } };
    writeFileSync(file, JSON.stringify({ nodes: w.config.nodes, recipes: { sample } }));
  };
  write('ok', true);
  const removal = await w.preview();
  expect(removal.steps[0]?.action).toBe('remove');
  write(17, true);
  expect((await w.apply(removal.planId)).outcome).toBe('stale');
  expect((await w.preview()).planId).toBeNull();
  write(17, false);
  expect((await w.preview()).planId).toBeNull();
  write('ok', false);
  expect((await w.preview()).steps[0]?.action).toBe('remove');
  expect(readFileSync(w.marker, 'utf8')).toBe('claim');
}, 30000);

test('oversized combined requests show the steps but cannot spend a plan ID', async () => {
  const w = await changeSetup();
  await w.connect(true, true);
  w.config.recipes.sample.groups.common.input.label = 'a'.repeat(1100000);
  w.save();
  writeFileSync(
    w.source,
    w.sourceText
      .replace("reason:groups.common?.label??'withdrawn'", "reason:'test'")
      .replace('action:action||null,before,', 'action:action||null,before:"b".repeat(1100000),'),
  );
  const entry = await w.preview();
  expect(entry.steps).toHaveLength(1);
  expect(entry.planId).toBeNull();
  expect(entry.reason).toMatch(/limit/);
  expect((await w.history()).entries).toHaveLength(1);
});

test('inventory-only Agents retain the original permission frame', () => {
  const { host, account } = workspace();
  const reader = inventoryRunner(host, account, false);
  const frame = JSON.stringify(reader.permit);
  expect(JSON.parse(frame)).toEqual({ account, os: host.platform });
  expect(inventoryRunner(host, account, false, true).permit.allowApply).toBe(true);
});
