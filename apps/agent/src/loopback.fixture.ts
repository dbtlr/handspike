// A real Hub and Agent on loopback, sharing one external workspace.
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
// eslint-disable-next-line @loomcli/host-bypass -- The recipe worker checks its real account, so the fixture must name it.
import { userInfo } from 'node:os';
import { join, resolve } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import type { Run } from '@handspike/api/tasks.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  request,
  readStatus,
  readInventory,
  planChanges,
  applyPlan,
  readHistory,
  runTask,
} from '@handspike/service/operator.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { expect, onTestFinished } from 'vite-plus/test';

import type { PrivilegedPaths } from './approvals.js';
import { connectAgent } from './connection.js';
import { inventoryRunner } from './inventory.js';

export function workspace() {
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
export const example = `
import {defineInventory} from '@handspike/api/recipe.js'
import {z} from 'zod'
export default defineInventory({
 input:z.strictObject({label:z.string()}),
 row:z.strictObject({key:z.string(),label:z.string()}),
 view:{id:'key',columns:{label:'Label'}},
 run: async groups=>({coverage:'complete',observedAt:new Date().toISOString(),rows:[{key:'a', label:groups.common.label}]})
})`;

export async function setup() {
  const w = workspace();
  writeFileSync(w.source, example);
  const { state, fleet, account, host } = w;
  const warnings: string[] = [];
  // Tests move this clock and check schedules themselves.
  const clock = {
    everyMs: 3_600_000,
    now: () => clock.time,
    time: Date.parse('2027-01-10T12:00:00Z'),
  };
  const start = (listen: string) =>
    startHub(state, listen, runOpenssl, (text) => warnings.push(text), { fleet, host }, clock);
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
  const connect = async (
    optIn = true,
    allowApply = false,
    allowScheduled = false,
    privileged?: { host: typeof host; paths: PrivilegedPaths; sudo: boolean },
  ) => {
    control.abort();
    control = new AbortController();
    connectAgent(
      pair,
      control.signal,
      () => {},
      optIn
        ? inventoryRunner(
            privileged?.host ?? host,
            account,
            privileged?.sudo ?? false,
            allowApply,
            allowScheduled,
            privileged?.paths,
          )
        : undefined,
    );
    await expect.poll(async () => (await readStatus(state))[0]?.status).toBe('connected');
  };
  const restart = async () => {
    control.abort();
    await hub.stop();
    hub = await start(listen);
  };
  // The Agent keeps running, and an action it has started goes on.
  const restartHub = async () => {
    await hub.stop();
    hub = await start(listen);
    await expect
      .poll(async () => (await readStatus(state))[0]?.status, { timeout: 10_000 })
      .toBe('connected');
  };
  const read = async (refresh = false) =>
    (await readInventory(state, 'sample', refresh)).entries[0]!;
  // An entry is final a moment before the Hub is free for the next one.
  const idle = async () =>
    expect
      .poll(
        async () => {
          try {
            await readInventory(state, 'sample', true);
            return '';
          } catch (error) {
            return String(error);
          }
        },
        { timeout: 5000 },
      )
      .not.toContain('Another refresh');
  const stop = async () => {
    control.abort();
    await hub.stop();
  };
  const checkAt = async (time: string) => {
    clock.time = Date.parse(time);
    await hub.checkSchedules();
  };
  return {
    ...w,
    checkAt,
    clock,
    connect,
    disconnect: async () => {
      control.abort();
      await expect.poll(async () => (await readStatus(state))[0]?.status).toBe('disconnected');
    },
    idle,
    pair,
    read,
    restart,
    restartHub,
    stop,
    sweep: async () => hub.checkOwed(),
    warnings,
  };
}

export async function changeSetup() {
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

// `act` reads its script from a file: one line per item, `key outcome`. With `named` it requires a
// schedule that names the Node, as a recipe does.
export async function taskSetup() {
  const w = await changeSetup();
  const script = join(w.dir, 'script');
  const log = join(w.dir, 'log');
  const health = join(w.dir, 'health');
  writeFileSync(script, 'a verified');
  writeFileSync(log, '');
  writeFileSync(health, '{"covered":["a"],"findings":[],"uncovered":[]}');
  const source = `${w.sourceText}
import {defineTasks} from '@handspike/api/recipe.js'
import {appendFileSync, existsSync, readFileSync} from 'node:fs'
const lines=()=>readFileSync(${JSON.stringify(script)},'utf8').split('\\n').map(l=>l.split(' '))
const log=text=>appendFileSync(${JSON.stringify(log)},text+'\\n')
export const tasks=defineTasks({
 input:z.strictObject({label:z.string()}), state:z.string(), settings:z.strictObject({x:z.number().default(1)}),
 tasks:{
  act:{ input:z.strictObject({named:z.boolean().default(false),tag:z.string().default('')}),
   async plan(c,i){ log('plan '+i.tag+c.preview); if(i.named&&c.schedule&&!c.scheduleNamesNode) return {blocked:'Name this Node.'}; if(lines()[0][0]==='blocked') return {blocked:'Not today.'}
     return lines().map(([key,o])=>o==='held'||o==='quiet'?{key,action:null,before:1,reason:o,...(o==='held'?{held:true}:{})}:{key,action:'go',before:1,reason:o})},
   async apply(item,c,i){ if(i.named&&c.schedule&&!c.scheduleNamesNode) return {outcome:'failed',reason:'Name this Node.'}
     log('go '+item.key+' '+JSON.stringify(c.managed))
     while(item.reason==='wait'&&!existsSync(${JSON.stringify(join(w.dir, 'go'))})) await Bun.sleep(20)
     if(item.reason==='throw') throw new Error('private')
     if(item.reason==='failed') return {outcome:'failed',reason:'No.',also:[{key:'dep',before:1,after:2}]}
     return {outcome:'verified',after:2,...(c.managed[item.key]?{state:'owned-'+item.key}:{})}}},
  look:{ input:z.strictObject({}), async inspect(c){ log('look '+(c.known.health??[]).join())
     const raw=JSON.parse(readFileSync(${JSON.stringify(health)},'utf8'))
     return {health: raw.reason?{outcome:'failed',...raw}:{outcome:'complete',...raw}}}}
 }})`;
  writeFileSync(w.source, source);
  const run = async (task = 'act', input: Run['input'] = {}, preview = false) =>
    (await runTask(w.state, 'sample', { input, preview, task })).entries[0]!;
  const entries = async () => (await readHistory(w.state, 'sample')).entries;
  const schedule = (schedules: object) => {
    Object.assign(w.config, { timeZone: 'UTC' });
    Object.assign(w.config.recipes.sample, { schedules });
    w.save();
  };
  const settled = async (count: number) => {
    await expect
      .poll(
        async () => {
          const runs = (await entries()).filter((e): e is Run => e.kind === 'run');
          return runs.filter((r) => r.finishedAt).length;
        },
        { timeout: 10_000 },
      )
      .toBe(count);
    await w.idle();
  };
  return {
    ...w,
    entries,
    go: () => writeFileSync(join(w.dir, 'go'), ''),
    log: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    run,
    schedule,
    script: (...lines: string[]) => writeFileSync(script, lines.join('\n')),
    setHealth: (value: object) => writeFileSync(health, JSON.stringify(value)),
    settled,
  };
}
