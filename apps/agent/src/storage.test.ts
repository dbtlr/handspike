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

test('a run that cannot be saved waits until storage works again', async () => {
  const w = await scheduled();
  await w.run();
  const unlock = lock(join(w.state, 'runs-sample.jsonl'));
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => w.warnings.at(-1)).toContain('Cannot save');
  unlock();
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(2);
  expect((await w.history()).toSorted()).toEqual(['12:30 ran verified', '13:00 skipped', 'run']);
});

test('a result that cannot be saved is asked for again, although the Node never left', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await w.run();
  w.script('b wait');
  const mine = expect(w.run()).rejects.toThrow();
  await expect.poll(() => w.log().at(-1)).toBe('go b {}');
  const unlock = lock(join(w.state, 'runs-sample.jsonl'));
  w.go();
  await mine;
  unlock();
  expect((await w.entries()).at(-1)).toMatchObject({ outcome: 'owed' });
  await w.sweep();
  expect((await w.entries()).at(-1)).toMatchObject({
    outcome: 'verified',
    steps: [{ key: 'b', outcome: 'verified' }],
  });
  expect(w.log().filter((line) => line === 'go b {}')).toHaveLength(1);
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
  const answers: string[] = [];
  const run: typeof runner.run = async (...command) => {
    const answer = await runner.run(...command);
    answers.push(answer);
    return answer;
  };
  connectAgent(pairing.parse(JSON.parse(pair)), stop.signal, () => {}, { ...runner, run });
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
  // A busy machine delays the answer. The pause after it lets the Hub fail to save it.
  await expect
    .poll(() => answers.some((answer) => answer.includes('updated')), { timeout: 10_000 })
    .toBe(true);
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
  expect(await w.history()).toEqual(['12:30 ran skipped']);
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

test('a time already missed, run or waiting is not decided again after a clock correction', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-10T13:10:00Z');
  await w.settled(1);
  await w.checkAt('2027-01-10T12:29:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  await w.checkAt('2027-01-10T13:00:01Z');
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().length).toBe(4);
  await w.checkAt('2027-01-10T13:30:01Z');
  await w.checkAt('2027-01-10T13:29:50Z');
  await w.checkAt('2027-01-10T13:30:05Z');
  w.go();
  await mine;
  await w.settled(3);
  const all = ['12:30 missed', '13:00 ran verified', '13:30 ran verified', 'run'];
  expect((await w.history()).toSorted()).toEqual(all);
  // A restart after a correction must not run a finished time again.
  await w.checkAt('2027-01-10T13:29:50Z');
  await w.stop();
  w.clock.time = Date.parse('2027-01-10T13:40:00Z');
  await w.restart();
  await w.checkAt('2027-01-10T13:40:00Z');
  expect((await w.history()).toSorted()).toEqual(all);
});

test('an edited schedule starts again, whatever the old one recorded under a wrong clock', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-11T12:10:00Z');
  await w.settled(1);
  await w.checkAt('2027-01-10T12:06:00Z');
  w.schedule({ often: { every: '20m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T12:06:05Z');
  await w.checkAt('2027-01-10T12:20:01Z');
  await w.settled(2);
  await w.checkAt('2027-01-10T12:40:01Z');
  await w.settled(3);
  expect((await w.history()).toSorted()).toEqual([
    '12:00 ran verified',
    '12:20 ran verified',
    '12:30 missed',
    '12:40 ran verified',
  ]);
  expect((await w.entries()).find((e) => e.kind === 'schedule')).toMatchObject({ count: 47 });
});

test('a run waiting for a time that a corrected clock has not reached never starts', async () => {
  const w = await scheduled();
  await w.checkAt('2027-01-10T12:50:01Z');
  await w.settled(1);
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().length).toBe(4);
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.checkAt('2027-01-10T12:40:00Z');
  w.go();
  await mine;
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.checkAt('2027-01-10T13:30:01Z');
  await w.settled(3);
  expect((await w.history()).toSorted()).toEqual([
    '12:30 ran verified',
    '13:00 missed',
    '13:30 ran verified',
    'run',
  ]);
});

test('an edit made while the workspace was invalid drops the times that passed', async () => {
  const w = await scheduled();
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  await w.checkAt('2027-01-10T12:30:01Z');
  w.schedule({ often: { every: '15m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T14:00:30Z');
  expect(await w.entries()).toMatchObject([
    { count: 4, first: '2027-01-10T12:30:00.000Z', outcome: 'skipped' },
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
