// A real Hub and Agent on loopback, sharing one external workspace.
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
// eslint-disable-next-line @loomcli/host-bypass -- The recipe worker checks its real account, so the fixture must name it.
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
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { processHandle } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import { expect, onTestFinished } from 'vite-plus/test';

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
  // Tests move this clock and check schedules themselves.
  const clock = {
    everyMs: 3_600_000,
    now: () => clock.time,
    time: Date.parse('2027-01-10T12:00:00Z'),
  };
  const start = (listen: string) =>
    startHub(state, listen, runOpenssl, () => {}, { fleet, host }, clock);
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
  const connect = async (optIn = true, allowApply = false, allowScheduled = false) => {
    control.abort();
    control = new AbortController();
    connectAgent(
      pair,
      control.signal,
      () => {},
      optIn ? inventoryRunner(host, account, false, allowApply, allowScheduled) : undefined,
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
    disconnect: () => control.abort(),
    pair,
    read,
    restart,
    stop,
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
