import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Attempt } from '@handspike/api/changes.js';
import type { Run } from '@handspike/api/tasks.js';
import { applyPlan, planChanges, readHistory, runTask } from '@handspike/service/operator.js';
import { expect } from 'vite-plus/test';
import { z } from 'zod';

import { example, setup } from './loopback.fixture.js';

/**
 * A recipe that installs names into a file, as a package manager would. A file named `hold-plan`,
 * `hold-<action>` or `block-once` holds its planner or an action, or fails one plan. A file named
 * `before-<action>` holds an action that has changed nothing yet, and `pass-plan` lets one held
 * planner go on. The list of actions names one only once it took effect, unless it is held before.
 */
export async function packages(...wanted: string[]) {
  const w = await setup();
  const f = (name: string) => join(w.dir, name);
  const disk = f('installed.json');
  const log = f('actions');
  writeFileSync(disk, '[]');
  writeFileSync(log, '');
  const text = `${example.replace('label:z.string()', 'items:z.array(z.string())').replace('groups.common.label', "''")}
import {defineChanges,defineTasks} from '@handspike/api/recipe.js'
import {appendFileSync,existsSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
const input=z.strictObject({items:z.array(z.string())}), state=z.string()
const f=n=>${JSON.stringify(w.dir)}+'/'+n
const read=()=>JSON.parse(readFileSync(f('installed.json'),'utf8'))
const write=v=>writeFileSync(f('installed.json'),JSON.stringify(v))
const log=t=>appendFileSync(f('actions'),t+'\\n')
export const changes=defineChanges({input,state,
 async plan({groups,managed,handBack}){
  if(existsSync(f('hold-plan'))){ writeFileSync(f('planning'),''); while(existsSync(f('hold-plan'))&&!existsSync(f('pass-plan'))) await Bun.sleep(20); rmSync(f('pass-plan'),{force:true}) }
  if(existsSync(f('block-once'))){ rmSync(f('block-once')); return {blocked:'Homebrew listing failed.'} }
  const have=read(), want=new Set(Object.values(groups).flatMap(g=>g.items))
  return [...new Set([...want,...Object.keys(managed)])].sort().map(key=>{
   const here=have.includes(key), mine=key in managed
   const lost=handBack?'hand-back':here?'uninstall':'release'
   const action=want.has(key)?(handBack||(here&&mine)?null:here?'adopt':'install'):lost
   return {key,action,before:here,reason:want.has(key)?'selected':'dropped'}})},
 async apply({key,action}){
  const held=existsSync(f('before-'+action))
  if(held) log(action+' '+key)
  while(existsSync(f('before-'+action))) await Bun.sleep(20)
  if(action==='install') write([...read(),key])
  if(action==='uninstall') write(read().filter(k=>k!==key))
  if(!held) log(action+' '+key)
  while((key.startsWith('slow')||existsSync(f('hold-'+action)))&&!existsSync(f('go'))) await Bun.sleep(20)
  const keep=action==='install'||action==='adopt'
  return {outcome:'verified',after:keep,state:keep?action:null}}})
export const tasks=defineTasks({input,state,settings:z.strictObject({}),tasks:{update:{input:z.strictObject({}),
 async plan({managed}){const have=read();return Object.keys(managed).map(key=>have.includes(key)
  ?{key,action:'upgrade',before:1,reason:'old'}:{key,action:null,held:true,before:null,reason:'Not installed.'})},
 async apply({key}){log('upgrade '+key);while(existsSync(f('hold-upgrade'))) await Bun.sleep(20);return {outcome:'verified',after:2}}}}})`;
  writeFileSync(w.source, text);
  const want = (...items: string[]) => {
    Object.assign(w.config.recipes.sample, { groups: { common: { input: { items } } } });
    w.save();
  };
  want(...wanted);
  const plan = async (handBack = false) =>
    (await planChanges(w.state, 'sample', 'node-a', handBack)).entries[0]!;
  const apply = async (handBack = false) =>
    applyPlan(w.state, 'sample', (await plan(handBack)).planId!);
  const history = async () => (await readHistory(w.state, 'sample')).entries;
  const attempts = async () => (await history()).filter((e): e is Attempt => e.kind === 'apply');
  const runs = async () => (await history()).filter((e): e is Run => e.kind === 'run');
  const settledAll = async (timeout = 8000) => {
    await expect
      .poll(
        async () =>
          [...(await attempts()), ...(await runs())].filter((e) => e.outcome === 'owed').length,
        { timeout },
      )
      .toBe(0);
    await w.idle();
  };
  return {
    ...w,
    actions: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    apply,
    attempts,
    has: (n: string) => existsSync(f(n)),
    history,
    installed: () => z.array(z.string()).parse(JSON.parse(readFileSync(disk, 'utf8'))),
    off: (n: string) => rmSync(f(n), { force: true }),
    on: (n: string) => writeFileSync(f(n), ''),
    plan,
    runs,
    settledAll,
    text,
    update: async () => runTask(w.state, 'sample', { input: {}, preview: false, task: 'update' }),
    want,
  };
}

/** `jq` and `zellij` are managed, the Node is away, and `zellij` lost its last selection. */
export async function dropped() {
  const w = await packages('jq', 'zellij');
  await w.connect(true, true);
  await w.apply();
  await w.disconnect();
  w.want('jq');
  return w;
}
