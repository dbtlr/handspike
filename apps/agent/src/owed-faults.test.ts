import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import type { Run } from '@handspike/api/tasks.js';
import {
  cancelWork,
  planChanges,
  readHistory,
  readStatus,
  request,
  runTask,
} from '@handspike/service/operator.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { connectAgent } from './connection.js';
import { inventoryRunner } from './inventory.js';
import { taskSetup } from './loopback.fixture.js';
import { packages } from './packages.fixture.js';

type W = Awaited<ReturnType<typeof taskSetup>>;
const runs = async (w: W) =>
  (await readHistory(w.state, 'sample')).entries.filter((e): e is Run => e.kind === 'run');
const act = (tag: string) => ({ input: { tag }, task: 'act' });
const often = (every = '30m') => ({ often: { every, run: act('s') } });
function readOnly(path: string) {
  chmodSync(path, 0o400);
  const unlock = () => chmodSync(path, 0o600);
  onTestFinished(unlock);
  return unlock;
}

test('a later task of a schedule removed meanwhile does not start', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', run: [act('one'), act('two')] } });
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(2);
  w.clock.everyMs = 5000;
  await w.restart();
  w.script('a wait');
  await w.connect(true, true, true);
  await expect.poll(() => w.log().length).toBe(2);
  w.schedule({}); // Saved while the first task runs.
  w.go();
  await w.settled(2);
  expect(w.log().filter((l) => l.startsWith('plan two'))).toEqual([]);
});

test('a removed schedule does not run because another recipe cannot be saved', async () => {
  const w = await taskSetup();
  const { sample } = w.config.recipes;
  writeFileSync(w.source.replace('sample', 'aaa'), readFileSync(w.source));
  const recipes = {
    aaa: { ...sample, schedules: often() },
    sample: { ...sample, schedules: often() },
  };
  Object.assign(w.config, { recipes, timeZone: 'UTC' });
  w.save();
  const path = join(w.state, 'runs-aaa.jsonl');
  writeFileSync(path, '', { mode: 0o600 });
  await w.checkAt('2027-01-10T12:05:00Z');
  readOnly(path);
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(1);
  Object.assign(w.config.recipes, { sample }); // The schedule of sample is gone.
  w.save();
  w.clock.time = Date.parse('2027-01-10T13:00:01Z');
  await w.connect(true, true, true);
  await w.settled(1);
  expect(w.log()).toEqual([]);
});

for (const [name, file, text] of [
  ['a truncated journal', 'changes-other.json', '{"entries":['],
  ['a journal of the earlier build', 'changes-other.json', '{"entries":[],"owners":{}}'],
  ['a damaged run history', 'runs-other.jsonl', '{\n'],
] as const) {
  test(`${name} of one recipe does not stop another recipe`, async () => {
    const w = await taskSetup(); // fleet.json has only the recipe sample.
    await w.run(); // Owed to the Node.
    await w.stop();
    writeFileSync(join(w.state, file), text, { mode: 0o600 });
    await w.restart();
    await w.connect(true, true);
    await Bun.sleep(500);
    expect(w.log()).not.toEqual([]);
  });
}
test('a recipe whose history cannot be written does not stop another on that Node', async () => {
  const w = await taskSetup();
  writeFileSync(w.source.replace('sample', 'other'), readFileSync(w.source));
  Object.assign(w.config.recipes, { other: structuredClone(w.config.recipes.sample) });
  w.save();
  await runTask(w.state, 'other', { ...act('o'), preview: false }); // Owed first.
  await w.run(); // Then sample.
  readOnly(join(w.state, 'runs-other.jsonl'));
  await w.connect(true, true);
  await Bun.sleep(400);
  await w.sweep();
  expect(w.log()).not.toEqual([]);
});

test('a clock that was briefly behind runs no time from before the schedule was read', async () => {
  const w = await taskSetup();
  w.schedule(often());
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:05:00Z'); // The Hub reads the schedule for the first time.
  await w.checkAt('2027-01-10T10:50:00Z'); // A wrong clock,
  await w.checkAt('2027-01-10T12:05:10Z'); // corrected.
  await Bun.sleep(500);
  expect(w.log()).toEqual([]);
});

test('a Node can have any valid name, even one that every object has', async () => {
  const w = await taskSetup();
  Object.assign(w.config.nodes, {
    constructor: { account: w.account, os: w.host.platform, tags: [] },
  });
  w.save();
  await request(w.state, 'constructor');
  await w.connect(true, true);
  const stop = new AbortController();
  onTestFinished(() => stop.abort());
  const pair = pairing.parse(
    JSON.parse(readFileSync(join(w.state, 'pairings/constructor.json'), 'utf8')),
  );
  connectAgent(pair, stop.signal, () => {}, inventoryRunner(w.host, w.account, false, true));
  await expect
    .poll(async () => (await readStatus(w.state)).every((s) => s.status === 'connected'))
    .toBe(true);
  const { entries } = await planChanges(w.state, 'sample');
  const plan = entries.map((e) => [e.node, Boolean(e.planId)]);
  expect(plan).toEqual([
    ['node-a', true],
    ['constructor', true],
  ]);
  const call = { ...act('x'), node: 'constructor', preview: false };
  expect((await runTask(w.state, 'sample', call)).entries).toMatchObject([
    { node: 'constructor', outcome: 'verified' },
  ]);
});

test('a preview collects a pending result first, and starts nothing', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await w.run();
  w.script('b wait');
  const mine = expect(w.run()).rejects.toThrow();
  await expect.poll(() => w.log().at(-1)).toBe('go b {}');
  const unlock = readOnly(join(w.state, 'runs-sample.jsonl'));
  w.go();
  await mine;
  unlock(); // Storage works again. The Node never left.
  await w.run('act', {}, true);
  expect((await runs(w)).at(-1)?.outcome).toBe('verified');
});

test('an item can have a key that every object has', async () => {
  const w = await packages('constructor');
  await w.connect(true, true);
  const { steps } = await w.apply();
  expect(steps[0]).not.toHaveProperty('reasonForOutcome');
});

test('an item key that the Hub cannot keep is refused before anything runs', async () => {
  const w = await packages('__proto__');
  await w.connect(true, true);
  expect(await w.plan()).toMatchObject({
    planId: null,
    reason: expect.stringContaining('Cannot plan'),
    steps: [],
  });
  const t = await taskSetup();
  await t.connect(true, true);
  t.script('b verified', '__proto__ verified');
  expect(await t.run()).toMatchObject({ outcome: 'failed', steps: [] });
  expect(t.log()).toEqual(['plan false']);
});

test('a cancel that cannot be saved never says that nothing is owed', async () => {
  const w = await taskSetup();
  const { id } = await w.run();
  const unlock = readOnly(join(w.state, 'runs-sample.jsonl'));
  await expect(cancelWork(w.state, 'sample', { id })).rejects.toThrow(/may still be owed/u);
  unlock();
  expect(await runs(w)).toMatchObject([{ outcome: 'owed' }]);
});

test('an Agent that returns without its opt-in has no results, and does not hold up the Hub', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().length).toBe(2);
  await w.disconnect();
  await mine;
  await w.connect(false);
  await expect.poll(async () => (await runs(w))[0]?.outcome, { timeout: 4000 }).toBe('uncertain');
  await planChanges(w.state, 'sample');
});

test('a run whose last result arrives late ends with it, without another plan', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  w.script('a wait');
  const mine = Promise.allSettled([w.run()]);
  await expect.poll(() => w.log().length).toBe(2);
  await w.restartHub();
  await mine;
  w.script('a quiet', 'new verified');
  w.go();
  await expect.poll(async () => (await runs(w))[0]?.outcome, { timeout: 4000 }).toBe('verified');
  expect(w.log()).toEqual(['plan false', 'go a {}']);
});

test('a schedule removed while its task plans, or between its actions, sends nothing more', async () => {
  const w = await taskSetup();
  const files = { hold: join(w.dir, 'hold'), planning: join(w.dir, 'planning') };
  const hold = `if (existsSync(${JSON.stringify(files.hold)})) {
    appendFileSync(${JSON.stringify(files.planning)}, 'x')
    while (existsSync(${JSON.stringify(files.hold)})) await Bun.sleep(20)
  }
  log('plan '`;
  writeFileSync(w.source, readFileSync(w.source, 'utf8').replace("log('plan '", hold));
  w.schedule(often());
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.connect(true, true, true);
  writeFileSync(files.hold, '');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => existsSync(files.planning)).toBe(true);
  w.schedule({});
  rmSync(files.hold);
  await w.settled(1);
  expect(w.log()).toEqual(['plan sfalse']);
  w.schedule(often());
  await w.checkAt('2027-01-10T12:31:00Z');
  w.script('a wait', 'b verified');
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  w.schedule({});
  w.go();
  await w.settled(2);
  expect(w.log().at(-1)).toBe('go a {}');
  expect((await runs(w)).map((r) => r.outcome)).toEqual(['skipped', 'cancelled']);
});

test('a false time that is withdrawn never replaces the run a Node is rightly owed', async () => {
  const w = await taskSetup();
  w.schedule(often());
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(1);
  await w.idle();
  // The Hub's one clock is right again as soon as the run for the false time is on disk.
  const file = join(w.state, 'runs-sample.jsonl');
  let ahead = Date.parse('2027-01-10T13:00:01Z');
  Object.defineProperty(w.clock, 'time', {
    get() {
      if (readFileSync(file, 'utf8').includes('"due":"2027-01-10T13:00')) {
        ahead = Date.parse('2027-01-10T12:31:00Z');
      }
      return ahead;
    },
    set() {},
  });
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(2);
  await w.idle();
  await w.connect(true, true, true);
  await w.settled(2);
  expect((await runs(w)).map((r) => r.outcome)).toEqual(['verified', 'missed']);
});

test('work stays owed while the workspace misses its Node, and runs after the repair', async () => {
  const w = await taskSetup();
  await w.run();
  const nodes = { ...w.config.nodes };
  Object.assign(w.config, { nodes: {} });
  w.save();
  await w.connect(true, true);
  await w.sweep();
  expect(await runs(w)).toMatchObject([
    { outcome: 'owed', reason: expect.stringContaining('Node definition') },
  ]);
  Object.assign(w.config, { nodes });
  w.save();
  await w.sweep();
  expect(await runs(w)).toMatchObject([{ outcome: 'verified' }]);
});

test('a recipe whose selector names a missing Node loses no schedule, and stops no other', async () => {
  const w = await taskSetup();
  const { sample } = w.config.recipes;
  writeFileSync(w.source.replace('sample', 'other'), readFileSync(w.source));
  const use = (change: object, schedules = often()) => {
    const recipes = {
      other: { ...sample, schedules: { often: { every: '30m', run: act('other') } } },
      sample: { ...sample, schedules, ...change },
    };
    Object.assign(w.config, { recipes, timeZone: 'UTC' });
    w.save();
  };
  use({});
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(1);
  // One edit removes the schedule and leaves a selector that cannot be right.
  use({ on: { nodes: ['gone'] } }, {} as ReturnType<typeof often>);
  await w.checkAt('2027-01-10T12:31:00Z');
  await w.connect(true, true, true);
  await expect.poll(() => w.log()).toEqual(['plan otherfalse', 'go a {}']);
  await w.idle();
  expect(await runs(w)).toMatchObject([
    { outcome: 'owed', reason: expect.stringContaining('invalid') },
  ]);
  use({});
  await w.checkAt('2027-01-10T12:32:00Z');
  await w.sweep();
  expect(await runs(w)).toMatchObject([{ outcome: 'verified' }]);
  await w.disconnect();
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(2);
  use({ on: { nodes: ['gone'] } }, {} as ReturnType<typeof often>);
  await w.checkAt('2027-01-10T13:01:00Z');
  use({}, {} as ReturnType<typeof often>);
  await w.checkAt('2027-01-10T13:02:00Z');
  expect((await runs(w)).map((r) => r.outcome)).toEqual(['verified', 'skipped']);
});

// Two schedules come due while the Hub is busy, so both wait for their turn.
async function twoWaiting() {
  const w = await taskSetup();
  const run = act('s');
  w.schedule({ first: { every: '30m', run }, second: { every: '30m', run } });
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.connect(true, true, true);
  w.script('a wait');
  const mine = w.run();
  await expect.poll(() => w.log().at(-1)).toBe('go a {}');
  await w.checkAt('2027-01-10T12:30:01Z');
  const reads = { count: 0 };
  let time = Date.parse('2027-01-10T12:30:02Z');
  Object.defineProperty(w.clock, 'time', {
    get() {
      reads.count++;
      return time;
    },
    set(next: number) {
      time = next;
    },
  });
  const scheduled = async () =>
    (await runs(w)).filter((r) => r.trigger.kind === 'schedule').map((r) => r.outcome);
  return { ...w, mine, reads, scheduled };
}

test('two waiting schedules of an invalid recipe leave the Hub free until the next check', async () => {
  const w = await twoWaiting();
  Object.assign(w.config.recipes.sample, { on: { nodes: ['gone'] } });
  w.save();
  w.go();
  await w.mine;
  await Bun.sleep(300);
  const before = w.reads.count;
  await Bun.sleep(500);
  expect(w.reads.count - before).toBeLessThan(5);
  await w.checkAt('2027-01-10T12:30:10Z');
  await w.idle();
  expect(await w.scheduled()).toEqual([]);
  Object.assign(w.config.recipes.sample, { on: undefined });
  w.save();
  await w.checkAt('2027-01-10T12:30:20Z');
  await expect.poll(w.scheduled).toEqual(['verified', 'verified']);
});

test('two waiting schedules that cannot be saved leave the Hub free until the next check', async () => {
  const w = await twoWaiting();
  w.go();
  const unlock = readOnly(join(w.state, 'runs-sample.jsonl'));
  await expect(w.mine).rejects.toThrow();
  await Bun.sleep(300);
  const before = w.reads.count;
  await Bun.sleep(500);
  const during = w.reads.count - before;
  unlock();
  expect(during).toBeLessThan(5);
  await w.checkAt('2027-01-10T12:30:20Z');
  await expect.poll(w.scheduled).toEqual(['verified', 'verified']);
});

test('a run that had to wait still starts before one that came due later', async () => {
  const w = await taskSetup();
  // The file lists the later time first.
  w.schedule({
    afternoon: { daily: '13:00', run: act('late') },
    noon: { daily: '12:30', run: act('early') },
  });
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.connect(true, true, true);
  await w.run('look');
  const unlock = readOnly(join(w.state, 'runs-sample.jsonl'));
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => w.warnings.at(-1)).toContain('Cannot save');
  await w.idle();
  unlock();
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.settled(3);
  expect(w.log().filter((line) => line.startsWith('plan'))).toEqual([
    'plan earlyfalse',
    'plan latefalse',
  ]);
});
