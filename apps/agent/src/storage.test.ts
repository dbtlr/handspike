import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import type { History } from '@handspike/api/tasks.js';
import { startHub } from '@handspike/hub/src/hub.js';
import {
  applyPlan,
  planChanges,
  readStatus,
  request,
  runTask,
} from '@handspike/service/operator.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { connectAgent } from './connection.js';
import { inventoryRunner } from './inventory.js';
import { example, setup, taskSetup } from './loopback.fixture.js';

const often = { often: { every: '30m', run: { task: 'act' } } };
// A failed test must still leave a folder that cleanup can remove.
function lock(path: string) {
  const { mode } = statSync(path);
  const unlock = () => chmodSync(path, mode);
  chmodSync(path, mode & 0o500);
  onTestFinished(unlock);
  return unlock;
}
const outcomes = (entries: History['entries']) =>
  entries.map((e) => {
    if (e.kind === 'schedule') {
      return `${e.first.slice(11, 16)} ${e.outcome}`;
    }
    return e.kind === 'run' && e.trigger.kind === 'schedule'
      ? `${e.trigger.due.slice(11, 16)} ran ${e.outcome}`
      : e.kind;
  });
async function scheduled(schedules: object = often) {
  const w = await taskSetup();
  w.schedule(schedules);
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  return { ...w, history: async () => outcomes(await w.entries()) };
}

test('a failed save of schedule state delays that run instead of stopping the schedule', async () => {
  const w = await scheduled();
  const unlock = lock(w.state);
  await expect(w.checkAt('2027-01-10T12:30:01Z')).rejects.toThrow();
  unlock();
  await w.checkAt('2027-01-10T12:30:06Z');
  await w.settled(1);
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(2);
  expect(await w.history()).toEqual(['12:30 ran verified', '13:00 ran verified']);
});

test('a run that cannot be saved is recorded as missed, and the schedule goes on', async () => {
  const w = await scheduled();
  await w.run();
  const unlock = lock(join(w.state, 'runs-sample.jsonl'));
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => w.warnings.at(-1)).toContain('Cannot save');
  unlock();
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(2);
  expect(await w.history()).toEqual(['run', '12:30 missed', '13:00 ran verified']);
});

test('a run stopped before its first task is uncertain, never skipped by a task that never was', async () => {
  const w = await scheduled({
    often: { every: '30m', run: [{ task: 'act' }, { task: 'look' }] },
  });
  await w.run();
  const locked = Promise.withResolvers<() => void>();
  const { spawn } = w.host;
  w.host.spawn = (name, args, options) => {
    const child = spawn(name, args, options);
    if (args[0] === 'build') {
      locked.resolve(lock(w.state));
    }
    return child;
  };
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(async () => w.history()).toHaveLength(3);
  await expect.poll(() => w.warnings.at(-1)).toContain('Cannot save');
  (await locked.promise)();
  expect(await w.history()).toEqual(['run', '12:30 ran uncertain', '12:30 ran skipped']);
});

test('one Node that cannot save never frees the Hub while another still acts', async () => {
  const w = await setup();
  const gate = (node: string) => join(w.dir, `go-${node}`);
  writeFileSync(
    w.source,
    `${example}
import {defineChanges,defineTasks} from '@handspike/api/recipe.js'
import {existsSync} from 'node:fs'
const group=z.strictObject({label:z.string()})
export const changes=defineChanges({input:group,state:z.string(),
 async plan({managed}){return [{key:'x',action:managed.x?null:'claim',before:1,reason:'r'}]},
 async apply(){return {outcome:'verified',after:1,state:'owned'}}})
export const tasks=defineTasks({input:group,state:z.string(),settings:z.strictObject({}),tasks:{act:{input:z.strictObject({}),
 async plan(c){return [{key:'x',action:'go',before:1,reason:Object.values(c.groups)[0].label}]},
 async apply(item){while(!existsSync(${JSON.stringify(gate(''))}+item.reason)) await Bun.sleep(20)
  return {outcome:'verified',after:2,state:'updated'}}}}})`,
  );
  Object.assign(w.config.nodes, {
    'node-b': { account: w.account, os: w.host.platform, tags: [] },
  });
  Object.assign(w.config.recipes.sample, {
    groups: {
      a: { input: { label: 'a' }, on: { nodes: ['node-a'] } },
      b: { input: { label: 'b' }, on: { nodes: ['node-b'] } },
    },
  });
  w.save();
  await w.connect(true, true);
  await request(w.state, 'node-b');
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const pair = readFileSync(join(w.state, 'pairings/node-b.json'), 'utf8');
  const runner = inventoryRunner(w.host, w.account, false, true);
  connectAgent(pairing.parse(JSON.parse(pair)), stop.signal, () => {}, runner);
  await expect
    .poll(async () => (await readStatus(w.state)).every((s) => s.status === 'connected'))
    .toBe(true);
  for (const { planId } of (await planChanges(w.state, 'sample')).entries) {
    // eslint-disable-next-line no-await-in-loop
    expect((await applyPlan(w.state, 'sample', planId!)).outcome).toBe('verified');
  }
  const file = join(w.state, 'runs-sample.jsonl');
  const first = runTask(w.state, 'sample', { input: {}, preview: false, task: 'act' });
  const failed = expect(first).rejects.toThrow();
  await expect
    .poll(() => existsSync(file) && readFileSync(file, 'utf8').split('No verified reply').length)
    .toBe(3);
  const unlock = lock(w.state);
  writeFileSync(gate('b'), '');
  await Bun.sleep(300);
  unlock();
  await expect(planChanges(w.state, 'sample', 'node-b')).rejects.toThrow(/Another refresh/u);
  writeFileSync(gate('a'), '');
  await failed;
  expect((await planChanges(w.state, 'sample', 'node-b')).entries).toHaveLength(1);
});

test('a schedule removed while its recipe builds does not run', async () => {
  const w = await scheduled();
  const { spawn } = w.host;
  const building = Promise.withResolvers<void>();
  w.host.spawn = (name, args, options) => {
    const child = spawn(name, args, options);
    if (args[0] !== 'build') {
      return child;
    }
    building.resolve();
    const slow = async () => {
      const result = await child.exited;
      await Bun.sleep(300);
      return result;
    };
    return { ...child, exited: slow() };
  };
  await w.checkAt('2027-01-10T12:30:01Z');
  await building.promise;
  w.schedule({});
  await w.checkAt('2027-01-10T12:30:06Z');
  await Bun.sleep(600);
  expect(await w.history()).toEqual(['12:30 skipped']);
  expect(w.log()).toEqual([]);
});

test('a clock that was once ahead neither silences a schedule nor repeats a run', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-10T12:30:01Z');
  await w.settled(1);
  // A small correction must not run 12:30 again.
  await w.checkAt('2027-01-10T12:29:50Z');
  await w.checkAt('2027-01-10T12:30:05Z');
  await w.checkAt('2028-01-10T12:10:00Z');
  await w.checkAt('2027-01-10T12:59:00Z');
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(2);
  const runs = (await w.history()).filter((line) => line.includes('ran'));
  expect(runs).toEqual(['12:30 ran verified', '13:00 ran verified']);
});

test('a time already missed, skipped or waiting is not decided again after a clock correction', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-10T12:40:00Z');
  await w.checkAt('2027-01-10T12:29:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().length).toBe(2);
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.checkAt('2027-01-10T12:59:50Z');
  await w.checkAt('2027-01-10T13:00:05Z');
  w.go();
  await mine;
  await w.settled(2);
  expect((await w.history()).toSorted()).toEqual(['12:30 missed', '13:00 ran verified', 'run']);
  // A restart after a correction must not call a finished run missed.
  await w.checkAt('2027-01-10T12:59:50Z');
  await w.stop();
  w.clock.time = Date.parse('2027-01-10T13:10:00Z');
  await w.restart();
  expect((await w.history()).toSorted()).toEqual(['12:30 missed', '13:00 ran verified', 'run']);
});

test('an edited schedule starts again, whatever the old one recorded under a wrong clock', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-11T12:10:00Z');
  await w.checkAt('2027-01-10T12:06:00Z');
  w.schedule({ often: { every: '20m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T12:06:05Z');
  await w.checkAt('2027-01-10T12:20:01Z');
  await w.settled(1);
  await w.checkAt('2027-01-10T12:40:01Z');
  await w.settled(2);
  expect((await w.history()).toSorted()).toEqual([
    '12:20 ran verified',
    '12:30 missed',
    '12:40 ran verified',
  ]);
  expect((await w.entries()).find((e) => e.kind === 'schedule')).toMatchObject({ count: 48 });
});

// 13:00 waits behind a request when the clock goes back to 12:20 and the Hub stops.
async function stoppedAfterCorrection(every: string, restartAt: string) {
  const w = await taskSetup();
  w.schedule({ often: { every, run: { task: 'act' } } });
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:50:01Z');
  w.script('a wait');
  const mine = expect(w.run()).rejects.toThrow();
  await expect.poll(() => w.log().length).toBe(2);
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.checkAt('2027-01-10T12:20:00Z');
  await w.stop();
  await mine;
  w.go();
  w.clock.time = Date.parse(restartAt);
  await w.restart();
  w.script('a verified');
  await w.connect(true, true, true);
  const missed = async () =>
    (await w.entries()).flatMap((e) =>
      e.kind === 'schedule' ? [`${e.first.slice(11, 16)}-${e.last.slice(11, 16)} x${e.count}`] : [],
    );
  const ran = async () => outcomes(await w.entries()).filter((line) => line.includes(' ran '));
  return { ...w, missed, ran };
}

test('a stop after a clock correction records its missed times in order, and they never run', async () => {
  const w = await stoppedAfterCorrection('30m', '2027-01-10T13:20:00Z');
  expect(await w.missed()).toEqual(['12:30-13:00 x2']);
  await w.checkAt('2027-01-10T12:20:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.checkAt('2027-01-10T13:30:01Z');
  await expect.poll(w.ran).toEqual(['13:30 ran verified']);
});

test('a waiting time still ahead of the clock does not hide the times before it', async () => {
  const w = await stoppedAfterCorrection('10m', '2027-01-10T12:31:00Z');
  expect((await w.missed()).toSorted()).toEqual(['12:30-12:30 x1', '13:00-13:00 x1']);
  await w.checkAt('2027-01-10T12:40:01Z');
  await expect.poll(w.ran).toEqual(['12:40 ran verified']);
});

test('time missed under an invalid workspace stays missed when the repair edits the schedule', async () => {
  const w = await scheduled();
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  await w.checkAt('2027-01-10T12:30:01Z');
  w.schedule({ often: { every: '15m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T14:00:30Z');
  expect(await w.entries()).toMatchObject([
    { count: 3, outcome: 'missed', reason: 'The workspace was invalid at this time.' },
    { count: 1, first: '2027-01-10T14:00:00.000Z', outcome: 'skipped' },
  ]);
});

test('the client sets no idle limit on a run, which can stay silent for an hour', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  const spy = vi.spyOn(globalThis, 'fetch');
  onTestFinished(() => spy.mockRestore());
  await w.run();
  expect(spy.mock.calls[0]?.[1]).toMatchObject({ timeout: false });
});

test('a Hub without a workspace says so for every operation that needs one', async () => {
  const dir = join(makeScratchDirectory('bare'), 'hub');
  const hub = await startHub(dir, '127.0.0.1:0', runOpenssl);
  onTestFinished(async () => hub.stop());
  const call = { input: {}, preview: false, task: 'act' };
  await expect(applyPlan(dir, 'sample', crypto.randomUUID())).rejects.toThrow(/--fleet/u);
  await expect(planChanges(dir, 'sample')).rejects.toThrow(/--fleet/u);
  await expect(runTask(dir, 'sample', call)).rejects.toThrow(/--fleet/u);
});
