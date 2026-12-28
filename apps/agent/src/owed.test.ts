import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Run } from '@handspike/api/tasks.js';
import { cancelWork, readHistory, runTask } from '@handspike/service/operator.js';
import { expect, test } from 'vite-plus/test';

import { taskSetup } from './loopback.fixture.js';

type Setup = Awaited<ReturnType<typeof taskSetup>>;
const runs = async (w: Setup) =>
  (await readHistory(w.state, 'sample')).entries.filter((e): e is Run => e.kind === 'run');
const ended = async (w: Setup) => {
  await expect
    .poll(async () => (await runs(w)).every((r) => r.outcome !== 'owed'), { timeout: 5000 })
    .toBe(true);
  await w.idle();
  return runs(w);
};

test('a run asked of a Node that is away is owed, survives a restart and runs once on return', async () => {
  const w = await taskSetup();
  const asked = await w.run('act', { tag: 'x' });
  expect(asked).toMatchObject({ finishedAt: null, outcome: 'owed', steps: [] });
  expect(asked.reason).toContain('not connected');
  await w.restart();
  expect(await runs(w)).toEqual([asked]);
  await w.connect(true, true);
  const [done, ...rest] = await ended(w);
  expect(rest).toEqual([]);
  expect(done).toMatchObject({ at: asked.at, id: asked.id, outcome: 'verified' });
  expect(done?.finishedAt).not.toBeNull();
  await w.connect(true, true);
  await w.sweep();
  expect(w.log()).toEqual(['plan xfalse', 'go a {}']);
});

test('an action that outlives its connection is recorded on return and never repeated', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  w.script('a verified', 'b wait', 'c verified');
  const request = Promise.allSettled([w.run()]);
  await expect.poll(() => w.log().length).toBe(3);
  await w.restartHub();
  await request;
  expect((await runs(w))[0]).toMatchObject({
    outcome: 'owed',
    steps: [{ outcome: 'verified' }, { outcome: 'uncertain' }, { outcome: 'unattempted' }],
  });
  w.go();
  expect(await ended(w)).toMatchObject([
    { outcome: 'verified', steps: [{ key: 'a' }, { key: 'b' }, { key: 'c' }] },
  ]);
  expect(w.log().filter((line) => line.startsWith('go'))).toEqual([
    'go a {}',
    'go b {}',
    'go c {}',
  ]);
});

const often = { often: { every: '30m', run: [{ task: 'act' }, { task: 'look' }] } };
const goes = (w: Setup) => w.log().filter((line) => line.startsWith('go'));
// The Agent restarts, which ends the action and forgets its result.
async function loseResult(w: Setup, ...next: string[]) {
  w.script('a wait', 'b verified');
  const request = w.run();
  await expect.poll(() => w.log().length).toBe(2);
  await w.disconnect();
  const { id } = await request;
  w.script(...next);
  return id;
}

test('a lost result is settled by a new plan, and the other items go on', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await loseResult(w, 'a held', 'b verified');
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([
    {
      outcome: 'uncertain',
      steps: [
        { key: 'a', outcome: 'uncertain', reasonForOutcome: expect.stringContaining('Now held') },
        { key: 'b', outcome: 'verified' },
      ],
    },
  ]);
});

test('an action proposed again after a lost result runs once more and says so', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await loseResult(w, 'a verified');
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([
    {
      outcome: 'verified',
      steps: [{ key: 'a', reasonForOutcome: expect.stringContaining('An earlier go was sent') }],
    },
  ]);
});

test('a second lost result ends the entry and nothing runs a third time', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await loseResult(w, 'a wait', 'b verified');
  await w.connect(true, true);
  await expect.poll(() => goes(w).length).toBe(2);
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([
    {
      outcome: 'uncertain',
      reason: 'The result was lost twice.',
      steps: [{ outcome: 'uncertain' }, { outcome: 'unattempted' }],
    },
  ]);
  expect(goes(w)).toHaveLength(2);
});

test('a refusal after a lost result reports the unknown action, not a task that never began', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  await loseResult(w, 'blocked');
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([
    { outcome: 'uncertain', reason: 'Not today.', steps: [{ outcome: 'uncertain' }, {}] },
  ]);
});

test('cancelled work ends at once unless an action is in flight, whose result still counts', async () => {
  const w = await taskSetup();
  const waiting = await w.run();
  const { entries } = await cancelWork(w.state, 'sample', { id: waiting.id });
  expect(entries).toMatchObject([{ id: waiting.id, outcome: 'cancelled' }]);
  await expect(cancelWork(w.state, 'sample', { id: waiting.id })).rejects.toThrow(
    /may still be owed/u,
  );
  await w.connect(true, true);
  expect(w.log()).toEqual([]);
  w.script('a wait', 'b verified');
  const request = w.run();
  await expect.poll(() => w.log().length).toBe(2);
  const [{ id }] = (await readHistory(w.state, 'sample', { owed: true })).entries as [Run];
  expect((await cancelWork(w.state, 'sample', { id })).entries).toMatchObject([
    {
      finishedAt: null,
      outcome: 'owed',
      reason: expect.stringContaining('Waiting for the result'),
    },
  ]);
  w.go();
  expect(await request).toMatchObject({
    outcome: 'cancelled',
    steps: [{ outcome: 'verified' }, { outcome: 'unattempted' }],
  });
  expect((await readHistory(w.state, 'sample', { owed: true })).entries).toEqual([]);
});

test('a cancelled entry whose result is lost is uncertain and never runs again', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  const id = await loseResult(w, 'a verified', 'b verified');
  await cancelWork(w.state, 'sample', { id });
  await w.connect(true, true);
  expect(await ended(w)).toMatchObject([{ outcome: 'uncertain' }]);
  expect(goes(w)).toHaveLength(1);
});

test('cancelling while the Node plans sends no action', async () => {
  const w = await taskSetup();
  const text = readFileSync(w.source, 'utf8');
  writeFileSync(w.source, text.replace("log('plan '", "await Bun.sleep(500); log('plan '"));
  await w.connect(true, true);
  const request = w.run();
  await expect.poll(async () => (await runs(w))[0]?.reason).toBe('In progress.');
  const [{ id }] = (await runs(w)) as [Run];
  await cancelWork(w.state, 'sample', { id });
  expect(await request).toMatchObject({ outcome: 'cancelled', steps: [] });
  expect(goes(w)).toEqual([]);
});

test('owed scheduled work ends when its schedule changes, but its action is still collected', async () => {
  const w = await taskSetup();
  w.schedule(often);
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  w.script('a wait', 'b verified');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => w.log().length).toBe(2);
  w.schedule({});
  await w.checkAt('2027-01-10T12:31:00Z');
  w.go();
  expect(await ended(w)).toMatchObject([
    { outcome: 'cancelled', steps: [{ outcome: 'verified' }, { outcome: 'unattempted' }] },
    { outcome: 'skipped', task: 'look' },
  ]);
  w.schedule(often);
  await w.checkAt('2027-01-10T12:32:00Z');
  await w.disconnect();
  await w.checkAt('2027-01-10T13:00:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(4);
  w.schedule({});
  await w.connect(true, true, true);
  expect((await ended(w)).slice(2)).toMatchObject([{ outcome: 'skipped' }, { outcome: 'skipped' }]);
  expect(goes(w)).toHaveLength(1);
});

test('work owed for a time that the corrected clock has not reached does not run', async () => {
  const w = await taskSetup();
  w.schedule(often);
  await w.checkAt('2027-01-10T12:00:10Z');
  await w.checkAt('2027-01-19T12:30:01Z');
  await expect.poll(async () => (await runs(w)).length).toBe(2);
  await w.checkAt('2027-01-10T12:10:00Z');
  await w.connect(true, true, true);
  expect(await ended(w)).toMatchObject([{ outcome: 'missed' }, { outcome: 'missed' }]);
  expect(w.log()).toEqual([]);
});

test('an edited schedule runs at a time that the old one decided too early and never started', async () => {
  const w = await taskSetup();
  w.schedule(often);
  await w.checkAt('2027-01-10T12:05:00Z');
  await w.checkAt('2027-01-10T13:00:01Z'); // A wrong clock,
  await expect.poll(async () => (await runs(w)).length).toBe(2);
  await w.checkAt('2027-01-10T12:06:00Z'); // corrected.
  w.schedule({ often: { every: '20m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T12:06:05Z');
  await w.connect(true, true, true);
  for (const [time, count] of [
    ['12:20', 1],
    ['12:40', 2],
    ['13:00', 3],
    ['13:20', 4],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    await w.checkAt(`2027-01-10T${time}:01Z`);
    // eslint-disable-next-line no-await-in-loop
    await expect.poll(() => goes(w)).toHaveLength(count);
    // eslint-disable-next-line no-await-in-loop
    await w.idle();
  }
});

test('a time that ran under the old schedule does not run again for an edited one', async () => {
  const w = await taskSetup();
  w.schedule(often);
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:05:00Z');
  w.script('a failed');
  await w.checkAt('2027-01-10T13:00:01Z'); // A wrong clock,
  await w.settled(2);
  expect((await runs(w)).map((r) => r.outcome)).toEqual(['failed', 'skipped']);
  await w.checkAt('2027-01-10T12:41:00Z'); // corrected.
  w.schedule({ often: { every: '20m', run: { task: 'act' } } });
  await w.checkAt('2027-01-10T12:41:05Z');
  await w.checkAt('2027-01-10T13:00:01Z');
  await w.idle();
  expect(goes(w)).toHaveLength(1);
  await w.checkAt('2027-01-10T13:20:01Z');
  await expect.poll(() => goes(w)).toHaveLength(2);
});

test('a recipe that does not build keeps its own work owed and holds up no other', async () => {
  const w = await taskSetup();
  const valid = readFileSync(w.source, 'utf8');
  writeFileSync(w.source.replace('sample', 'other'), valid);
  Object.assign(w.config.recipes, { other: w.config.recipes.sample });
  w.save();
  const first = await w.run('act', { tag: 'first' });
  writeFileSync(w.source, 'export default (');
  await w.connect(true, true);
  const call = { input: { tag: 'other' }, preview: false, task: 'act' };
  expect((await runTask(w.state, 'other', call)).entries).toMatchObject([{ outcome: 'verified' }]);
  expect(await runs(w)).toMatchObject([
    { id: first.id, outcome: 'owed', reason: expect.stringContaining('invalid') },
  ]);
  writeFileSync(w.source, valid);
  await w.sweep();
  expect(await runs(w)).toMatchObject([{ id: first.id, outcome: 'verified' }]);
});

test('an action ends with an Agent that is killed, so a new plan never overlaps it', async () => {
  const w = await taskSetup();
  const files = { done: join(w.dir, 'done'), started: join(w.dir, 'started') };
  const code = `export const tasks=async()=>{
    await Bun.write(${JSON.stringify(files.started)},'')
    await Bun.spawn(['/bin/sh','-c','sleep 3; echo > "$0"',${JSON.stringify(files.done)}]).exited }`;
  const item = { action: 'go', before: null, key: 'a', reason: 'r' };
  const base = { input: {}, known: {}, managed: {}, name: 'act', otherGroups: {}, settings: {} };
  const frame = {
    authority: { account: w.account, os: w.host.platform },
    code,
    groups: {},
    id: crypto.randomUUID(),
    revision: 'r',
    task: { ...base, item, preview: false, schedule: null },
  };
  const agent = `
    import {processHandle} from '@loomcli/core'
    import {inventoryRunner} from ${JSON.stringify(join(import.meta.dirname, 'inventory.ts'))}
    const runner = inventoryRunner(processHandle(), ${JSON.stringify(w.account)}, false, true)
    await runner.run(${JSON.stringify(frame)}, new AbortController().signal)`;
  const child = Bun.spawn([process.execPath, '-e', agent], { cwd: import.meta.dirname });
  await expect.poll(() => existsSync(files.started), { timeout: 5000 }).toBe(true);
  child.kill('SIGKILL');
  await Bun.sleep(3500);
  expect(existsSync(files.done)).toBe(false);
});
