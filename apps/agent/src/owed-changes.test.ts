import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Attempt } from '@handspike/api/changes.js';
import {
  applyPlan,
  cancelWork,
  planChanges,
  readHistory,
  runTask,
} from '@handspike/service/operator.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, test } from 'vite-plus/test';

import { example, setup } from './loopback.fixture.js';

/** A recipe that installs names into a file, as a package manager would. */
async function packages(...wanted: string[]) {
  const w = await setup();
  const disk = join(w.dir, 'installed.json');
  const log = join(w.dir, 'actions');
  const go = join(w.dir, 'go');
  writeFileSync(disk, '[]');
  writeFileSync(log, '');
  writeFileSync(
    w.source,
    `${example.replace('label:z.string()', 'items:z.array(z.string())').replace('groups.common.label', "''")}
import {defineChanges,defineTasks} from '@handspike/api/recipe.js'
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs'
const input=z.strictObject({items:z.array(z.string())}), state=z.string()
const read=()=>JSON.parse(readFileSync(${JSON.stringify(disk)},'utf8'))
const write=v=>writeFileSync(${JSON.stringify(disk)},JSON.stringify(v))
const log=t=>appendFileSync(${JSON.stringify(log)},t+'\\n')
export const changes=defineChanges({input,state,
 async plan({groups,managed,handBack}){
  const have=read(), want=new Set(Object.values(groups).flatMap(g=>g.items))
  return [...new Set([...want,...Object.keys(managed)])].sort().map(key=>{
   const here=have.includes(key), mine=key in managed
   const lost=handBack?'hand-back':here?'uninstall':'release'
   const action=want.has(key)?(handBack||(here&&mine)?null:here?'adopt':'install'):lost
   return {key,action,before:here,reason:want.has(key)?'selected':'dropped'}})},
 async apply({key,action}){
  log(action+' '+key)
  if(action==='install') write([...read(),key])
  if(action==='uninstall') write(read().filter(k=>k!==key))
  while(key.startsWith('slow')&&!existsSync(${JSON.stringify(go)})) await Bun.sleep(20)
  const keep=action==='install'||action==='adopt'
  return {outcome:'verified',after:keep,state:keep?action:null}}})
export const tasks=defineTasks({input,state,settings:z.strictObject({}),tasks:{update:{input:z.strictObject({}),
 async plan({managed}){const have=read();return Object.keys(managed).map(key=>have.includes(key)
  ?{key,action:'upgrade',before:1,reason:'old'}:{key,action:null,held:true,before:null,reason:'Not installed.'})},
 async apply({key}){log('upgrade '+key);return {outcome:'verified',after:2}}}}})`,
  );
  const want = (...items: string[]) => {
    Object.assign(w.config.recipes.sample, { groups: { common: { input: { items } } } });
    w.save();
  };
  want(...wanted);
  const plan = async (handBack = false) =>
    (await planChanges(w.state, 'sample', 'node-a', handBack)).entries[0]!;
  const apply = async (handBack = false) =>
    applyPlan(w.state, 'sample', (await plan(handBack)).planId!);
  const attempts = async () =>
    (await readHistory(w.state, 'sample')).entries.filter((e): e is Attempt => e.kind === 'apply');
  const ended = async () => {
    await expect
      .poll(async () => (await attempts()).every((a) => a.outcome !== 'owed'), { timeout: 5000 })
      .toBe(true);
    return attempts();
  };
  return {
    ...w,
    actions: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    apply,
    attempts,
    ended,
    go: () => writeFileSync(go, ''),
    installed: () => JSON.parse(readFileSync(disk, 'utf8')) as string[],
    plan,
    want,
  };
}

test('a removal reaches a Node that was away, after two edits and without reinstalling', async () => {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  expect((await w.apply()).outcome).toBe('verified');
  await w.disconnect();
  w.want('jq', 'ripgrep');
  const preview = await w.plan();
  expect(preview).toMatchObject({ reason: expect.stringContaining('not connected'), steps: [] });
  const attempt = await applyPlan(w.state, 'sample', preview.planId!);
  expect(attempt).toMatchObject({ finishedAt: null, outcome: 'owed', steps: [] });
  const update = { input: {}, preview: false, task: 'update' };
  await runTask(w.state, 'sample', update);
  // The second edit drops ripgrep again and also jq, which was still wanted at the request.
  w.want('fd');
  await w.restart();
  expect(w.actions()).toEqual(['install jq', 'install zellij']);
  await w.connect(true, true);
  expect((await w.ended()).at(-1)).toMatchObject({
    outcome: 'verified',
    planId: preview.planId,
    steps: [
      { action: 'install', key: 'fd' },
      { action: 'uninstall', key: 'jq' },
      { action: 'uninstall', key: 'zellij' },
    ],
  });
  await expect
    .poll(w.actions)
    .toEqual([
      'install jq',
      'install zellij',
      'install fd',
      'uninstall jq',
      'uninstall zellij',
      'upgrade fd',
    ]);
  expect(w.installed()).toEqual(['fd']);
  expect(await w.plan()).toMatchObject({ planId: null, steps: [{ action: null, key: 'fd' }] });
});

test('an apply outlives its connection, and the Hub records the result it kept', async () => {
  const w = await packages('a', 'slow', 'z');
  await w.connect(true, true);
  const request = Promise.allSettled([w.apply()]);
  await expect.poll(w.actions).toEqual(['install a', 'install slow']);
  await w.restartHub();
  await request;
  expect(await w.attempts()).toMatchObject([{ outcome: 'owed' }]);
  w.go();
  expect(await w.ended()).toMatchObject([
    { outcome: 'verified', steps: [{ key: 'a' }, { key: 'slow' }, { key: 'z' }] },
  ]);
  expect(w.actions()).toEqual(['install a', 'install slow', 'install z']);
  expect(await w.plan()).toMatchObject({ planId: null });
});

test('an apply with a lost result adopts what it did, names it, and finishes the rest', async () => {
  const w = await packages('a', 'gone', 'slow', 'z');
  await w.connect(true, true);
  const request = w.apply();
  await expect.poll(w.actions).toEqual(['install a', 'install gone', 'install slow']);
  await w.disconnect();
  expect((await request).outcome).toBe('owed');
  w.want('a', 'slow', 'z');
  w.go();
  await w.connect(true, true);
  const note = 'An earlier install was sent and its result was lost.';
  expect(await w.ended()).toMatchObject([
    {
      outcome: 'uncertain',
      steps: [
        { action: 'install', key: 'gone', outcome: 'uncertain' },
        { action: 'adopt', key: 'a', outcome: 'verified', reasonForOutcome: note },
        { action: 'adopt', key: 'slow', outcome: 'verified', reasonForOutcome: note },
        { action: 'install', key: 'z', outcome: 'verified', reasonForOutcome: note },
      ],
    },
  ]);
});

test('a second lost result ends an apply without another plan', async () => {
  const w = await packages('slow');
  await w.connect(true, true);
  const request = w.apply();
  await expect.poll(w.actions).toHaveLength(1);
  await w.disconnect();
  await request;
  await w.connect(true, true);
  await expect.poll(w.actions).toEqual(['install slow', 'adopt slow']);
  await w.connect(true, true);
  expect(await w.ended()).toMatchObject([
    { outcome: 'uncertain', reason: 'The result was lost twice.' },
  ]);
  expect(w.actions()).toHaveLength(2);
});

test('a later apply never turns an owed handback into an uninstall', async () => {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  await w.apply();
  await w.disconnect();
  w.want('jq');
  const replaced = await w.apply();
  await w.apply(true);
  w.want('fd', 'jq');
  await w.apply();
  await w.connect(true, true);
  const [, first, handBack, last] = await w.ended();
  expect(first).toMatchObject({ outcome: 'cancelled', planId: replaced.planId });
  expect(handBack?.steps.filter((s) => s.action)).toMatchObject([{ action: 'hand-back' }]);
  expect(last?.steps.filter((s) => s.action)).toMatchObject([{ action: 'install', key: 'fd' }]);
  expect(w.installed()).toEqual(['jq', 'zellij', 'fd']);
});

test('a reviewed plan that waits for a busy Hub keeps its exact steps and its stale check', async () => {
  const w = await packages('jq');
  Object.assign(w.config.recipes, { other: w.config.recipes.sample });
  w.save();
  writeFileSync(w.source.replace('sample', 'other'), readFileSync(w.source));
  await w.connect(true, true);
  const { planId } = await w.plan();
  Object.assign(w.config.recipes, { other: { groups: { x: { input: { items: ['slow'] } } } } });
  w.save();
  const blocker = (await planChanges(w.state, 'other')).entries[0]!;
  const first = applyPlan(w.state, 'other', blocker.planId!);
  await expect.poll(w.actions).toEqual(['install slow']);
  const second = applyPlan(w.state, 'sample', planId!);
  await expect.poll(async () => (await w.attempts()).length).toBe(1);
  w.want('jq', 'unseen');
  w.go();
  expect((await first).outcome).toBe('verified');
  expect((await second).outcome).toBe('stale');
  expect(w.actions()).toEqual(['install slow']);
});

test('the CLI lists and cancels owed work with the structured results', async () => {
  const w = await packages('jq');
  const { planId } = await w.apply();
  const cli = async (...argv: string[]) => {
    const process = mockProcess({ argv: [...argv, '--state', w.state, '--recipe', 'sample'] });
    expect(await handspike.run({ process }), process.stderr.text).toBe(0);
    return JSON.parse(process.stdout.text);
  };
  const owed = (await cli('history', '--owed')).entries;
  expect(owed).toMatchObject([{ kind: 'apply', outcome: 'owed', planId }]);
  expect(await cli('cancel', '--id', planId)).toMatchObject({
    entries: [{ outcome: 'cancelled', planId }],
    recipe: 'sample',
  });
  await expect(cancelWork(w.state, 'sample', { id: planId })).rejects.toThrow(/Nothing is owed/u);
  await w.connect(true, true);
  expect(w.actions()).toEqual([]);
});
