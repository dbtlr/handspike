import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { planChanges } from '@handspike/service/operator.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, test } from 'vite-plus/test';

import { inventoryRunner } from './inventory.js';
import { changeSetup, workspace } from './loopback.fixture.js';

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

test('a lost reply leaves the attempt owed and its ID spent, and a new plan settles it', async () => {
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
    finishedAt: null,
    kind: 'apply',
    outcome: 'owed',
    steps: [{ outcome: 'uncertain' }],
  });
  await expect(w.apply(entry.planId)).rejects.toThrow();
  writeFileSync(w.source, w.sourceText);
  await w.connect(true, true);
  await expect
    .poll(async () => (await w.history()).entries.at(-1), { timeout: 5000 })
    .toMatchObject({
      outcome: 'verified',
      steps: [
        {
          action: 'claim',
          before: 'claim',
          reasonForOutcome: 'An earlier claim was sent and its result was lost.',
        },
      ],
    });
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
  expect((await w.apply(before.planId)).outcome).toBe('owed');
  writeFileSync(w.source, w.sourceText);
  const fresh = await w.preview();
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  expect((await w.apply(fresh.planId)).outcome).toBe('owed');
  expect(await Bun.file(w.marker).exists()).toBe(false);
  expect((await w.history()).entries.at(-1)).toMatchObject({ outcome: 'owed' });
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

test('a blocked plan shows its steps without an ID, and owed work that meets it changes nothing', async () => {
  const w = await changeSetup();
  const step = `{key:'a',action:'claim',before:null,proposed:{version:'2'},reason:'beta'}`;
  writeFileSync(
    w.source,
    w.sourceText.replace('return [{', `return {blocked:'Not yet.',steps:[${step}]}; return [{`),
  );
  const away = await w.preview();
  expect(away).toMatchObject({ planId: expect.any(String), steps: [] });
  expect((await w.apply(away.planId)).outcome).toBe('owed');
  await w.connect(true, true);
  await expect
    .poll(async () => (await w.history()).entries.find((e) => e.kind === 'apply'))
    .toMatchObject({ outcome: 'refused', reason: 'Not yet.', steps: [] });
  await w.idle();
  const blocked = await w.preview();
  expect(blocked).toMatchObject({
    planId: null,
    reason: 'Not yet.',
    steps: [{ action: 'claim', before: null, key: 'a', proposed: { version: '2' } }],
  });
  expect((await w.history()).entries.at(-1)).toEqual(blocked);
  expect(await Bun.file(w.marker).exists()).toBe(false);
}, 30000);
