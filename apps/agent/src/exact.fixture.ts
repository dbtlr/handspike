import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Attempt } from '@handspike/api/changes.js';
import { applyPlan, planChanges, readHistory } from '@handspike/service/operator.js';
import { expect } from 'vite-plus/test';

import { example, setup } from './loopback.fixture.js';

type Catalog = Record<string, { version: string; needs?: string[] }>;

/**
 * A recipe that resolves versions and dependencies, as apt does, and requires exact review. A
 * dependency that no group selects is installed and stays unmanaged. The files `hold-<key>` hold
 * an action before it has an effect, `after-<key>` after it, and `hold-confirm` the confirmation.
 */
export async function exact(catalog: Catalog, ...wanted: string[]) {
  const w = await setup();
  const f = (name: string) => join(w.dir, name);
  const save = (name: string, value: unknown) => writeFileSync(f(name), JSON.stringify(value));
  const load = (name: string) => JSON.parse(readFileSync(f(name), 'utf8'));
  save('installed.json', {});
  save('catalog.json', catalog);
  writeFileSync(f('actions'), '');
  const text = `${example.replace('label:z.string()', 'items:z.array(z.string())').replace('groups.common.label', "''")}
import {defineChanges} from '@handspike/api/recipe.js'
import {appendFileSync,existsSync,readFileSync,writeFileSync} from 'node:fs'
const input=z.strictObject({items:z.array(z.string())}), state=z.strictObject({groups:z.array(z.string()),version:z.string()})
const f=n=>${JSON.stringify(w.dir)}+'/'+n
const read=n=>JSON.parse(readFileSync(f(n),'utf8'))
const log=t=>appendFileSync(f('actions'),t+'\\n')
const hold=async n=>{ if(existsSync(f(n))) writeFileSync(f('at-'+n),''); while(existsSync(f(n))) await Bun.sleep(20) }
const by=(groups,key)=>Object.keys(groups).filter(g=>groups[g].items.includes(key))
const record=(groups,key,version)=>by(groups,key).length?{groups:by(groups,key),version}:null
const confirm=async(steps,{groups})=>{
 log('confirm '+steps.map(s=>s.key).join()); await hold('hold-confirm')
 const have=read('installed.json')
 return steps.filter(s=>s.proposed!==undefined&&(have[s.key]??null)===s.proposed)
  .map(s=>({key:s.key,after:s.proposed,state:s.proposed===null?null:record(groups,s.key,s.proposed)}))}
export const changes=defineChanges({input,state,
 async plan({groups,managed,handBack}){
  if(existsSync(f('blocked'))) return {blocked:'Unfinished work.'}
  const have=read('installed.json'), catalog=read('catalog.json')
  const want=new Set(Object.values(groups).flatMap(g=>g.items)), steps=[]
  for(const key of [...new Set([...want,...Object.keys(managed)])].sort()){
   const before=have[key]??null, offer=catalog[key].version
   if(!want.has(key)){ steps.push(handBack?{key,action:'hand-back',before,reason:'dropped'}
     :before===null?{key,action:'release',before,reason:'dropped'}:{key,action:'uninstall',before,proposed:null,reason:'dropped'}); continue }
   if(!handBack&&before!==offer) steps.push({key,action:before===null?'install':'upgrade',before,proposed:offer,reason:'selected'})
   else steps.push({key,action:handBack||managed[key]?null:'adopt',before,reason:'selected'})}
  const keys=new Set(steps.map(s=>s.key))
  for(const step of [...steps]) for(const key of step.proposed?catalog[step.key].needs??[]:[]){
   if(have[key]||keys.has(key)) continue
   keys.add(key); steps.push({key,action:'install',before:null,proposed:catalog[key].version,reason:'dependency'})}
  return steps},
 async apply({key,action,proposed,before},{groups}){
  await hold('hold-'+key); log(action+' '+key)
  const have=read('installed.json')
  if(proposed) have[key]=proposed; if(proposed===null) delete have[key]
  writeFileSync(f('installed.json'),JSON.stringify(have))
  await hold('after-'+key)
  const now=have[key]??null
  return {outcome:'verified',after:now,state:action==='adopt'||proposed?record(groups,key,now):null}},
 confirm})`;
  writeFileSync(w.source, text);
  const select = (groups: Record<string, string[]>) => {
    Object.assign(w.config.recipes.sample, {
      groups: Object.fromEntries(
        Object.entries(groups).map(([k, items]) => [k, { input: { items } }]),
      ),
    });
    w.save();
  };
  select({ common: wanted });
  const plan = async (handBack = false) =>
    (await planChanges(w.state, 'sample', 'node-a', handBack)).entries[0]!;
  const history = async () => (await readHistory(w.state, 'sample')).entries;
  const last = async () => (await history()).findLast((e): e is Attempt => e.kind === 'apply')!;
  return {
    ...w,
    /** What ran on the Node, without the confirmations. */
    actions: () => lines(f('actions')).filter((line) => !line.startsWith('confirm')),
    apply: async (id: string | null) => applyPlan(w.state, 'sample', id!),
    confirmations: () => lines(f('actions')).filter((line) => line.startsWith('confirm')),
    ended: async () => {
      await expect.poll(async () => (await last()).outcome, { timeout: 8000 }).not.toBe('owed');
      await w.idle();
      return last();
    },
    history,
    /** Change what is installed on the Node, as another program would. */
    install: (packages: Record<string, string>) => save('installed.json', packages),
    installed: (): Record<string, string> => load('installed.json'),
    last,
    managed: (): Record<string, unknown> =>
      JSON.parse(readFileSync(join(w.state, 'changes-sample.json'), 'utf8')).owners['node-a']
        ?.items ?? {},
    off: (n: string) => rmSync(f(n), { force: true }),
    offer: (changed: Catalog) => save('catalog.json', { ...load('catalog.json'), ...changed }),
    on: (n: string) => writeFileSync(f(n), ''),
    plan,
    /** Wait until the Node stands at a held point. */
    reached: async (n: string) => expect.poll(() => existsSync(f(`at-${n}`))).toBe(true),
    select,
    text,
    /** The same recipe without the callback, which returns it to the default. */
    withoutConfirm: text.replace(',\n confirm})', '})'),
  };
}
const lines = (path: string) => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
