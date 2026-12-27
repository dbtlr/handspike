import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Run } from '@handspike/api/tasks.js';
import {
  applyPlan,
  planChanges,
  readFindings,
  readHistory,
  runTask,
} from '@handspike/service/operator.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, test } from 'vite-plus/test';

import { inventoryRunner } from './inventory.js';
import { changeSetup } from './loopback.fixture.js';

// `act` reads its script from a file: one line per item, `key outcome`.
async function taskSetup() {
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
  act:{ input:z.strictObject({tag:z.string().default('')}),
   async plan(c,i){ log('plan '+i.tag+c.preview); if(lines()[0][0]==='blocked') return {blocked:'Not today.'}
     return lines().map(([key,o])=>o==='held'||o==='quiet'?{key,action:null,before:1,reason:o,...(o==='held'?{held:true}:{})}:{key,action:'go',before:1,reason:o})},
   async apply(item,c){ log('go '+item.key+' '+JSON.stringify(c.managed))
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
  const settled = async (count: number) =>
    expect
      .poll(
        async () => {
          const runs = (await entries()).filter((e): e is Run => e.kind === 'run');
          return runs.filter((r) => r.finishedAt).length;
        },
        { timeout: 10_000 },
      )
      .toBe(count);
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
const act = { run: { task: 'act' } };

test('a request runs each item, keeps going after a failure and shares history with plans', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  const plan = (await planChanges(w.state, 'sample')).entries[0]!;
  await applyPlan(w.state, 'sample', plan.planId!);
  w.script('a verified', 'b failed', 'c verified', 'd held', 'e quiet');
  const result = await w.run('act', { tag: 'x' });
  expect(result).toMatchObject({
    input: { tag: 'x' },
    outcome: 'partial',
    quiet: 1,
    steps: [
      { after: 2, key: 'a', outcome: 'verified' },
      { also: [{ key: 'dep' }], key: 'b', outcome: 'failed', reasonForOutcome: 'No.' },
      { key: 'c', outcome: 'verified' },
      { held: true, key: 'd', outcome: 'unattempted' },
    ],
    trigger: { kind: 'operator' },
  });
  expect(w.log()).toEqual([
    'plan xfalse',
    'go a {"a":"owned"}',
    'go b {"a":"owned-a"}',
    'go c {"a":"owned-a"}',
  ]);
  expect((await w.entries()).map((e) => e.kind)).toEqual(['plan', 'apply', 'run']);
  await w.restart();
  expect((await w.entries()).at(-1)).toEqual(result);
});

test('an unclear result stops the Node, and a quiet or blocked task says so', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  w.script('a throw', 'b verified');
  expect(await w.run()).toMatchObject({
    outcome: 'uncertain',
    steps: [{ outcome: 'uncertain' }, { outcome: 'unattempted' }],
  });
  w.script('a quiet');
  expect(await w.run()).toMatchObject({ outcome: 'unchanged', quiet: 1, steps: [] });
  w.script('blocked');
  expect(await w.run()).toMatchObject({ outcome: 'refused', reason: 'Not today.' });
  expect(await w.run('nope')).toMatchObject({ outcome: 'refused' });
  expect(await w.run('act', { secret: 1 })).toMatchObject({ outcome: 'refused' });
});

test('a preview needs no write permission, saves nothing and lists every item', async () => {
  const w = await taskSetup();
  await w.connect();
  w.script('a verified', 'b quiet');
  expect(await w.run('act', {}, true)).toMatchObject({
    outcome: 'planned',
    quiet: 1,
    steps: [{ key: 'a', outcome: 'unattempted' }, { key: 'b' }],
  });
  expect(await w.run('look', {}, true)).toMatchObject({ outcome: 'refused' });
  expect(await w.entries()).toEqual([]);
  expect(await w.run()).toMatchObject({
    outcome: 'refused',
    reason: expect.stringContaining('--allow-apply'),
  });
  expect(w.log()).toEqual(['plan true']);
});

test('a run leaves an unaffected pending plan usable, and a changed record makes it stale', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  const first = (await planChanges(w.state, 'sample')).entries[0]!;
  w.script('z quiet');
  await w.run();
  expect((await applyPlan(w.state, 'sample', first.planId!)).outcome).toBe('verified');
  w.config.recipes.sample.groups = {} as typeof w.config.recipes.sample.groups;
  w.save();
  const removal = (await planChanges(w.state, 'sample')).entries[0]!;
  w.script('a verified');
  expect((await w.run()).outcome).toBe('verified');
  expect((await applyPlan(w.state, 'sample', removal.planId!)).outcome).toBe('stale');
});

test('a warning survives failed and incomplete checks and clears once its subject is examined', async () => {
  const w = await taskSetup();
  await w.connect();
  const old = { id: 'a/old', message: 'Old.', severity: 'warning', subject: 'a' };
  w.setHealth({ covered: ['a'], findings: [old], uncovered: [] });
  expect(await w.run('look')).toMatchObject({
    checks: { health: { cleared: [], opened: ['a/old'] } },
    outcome: 'verified',
  });
  const stored = async () => (await readFindings(w.state, 'sample')).entries[0]!;
  const [before] = (await stored()).findings;
  w.setHealth({ reason: 'Offline.' });
  expect(await w.run('look')).toMatchObject({ outcome: 'failed' });
  expect(await stored()).toMatchObject({ findings: [before], latest: { outcome: 'failed' } });
  w.setHealth({ covered: ['b'], findings: [], uncovered: ['a'] });
  await w.run('look');
  expect(await stored()).toMatchObject({ findings: [before], uncovered: ['a'] });
  // Forgetting a known subject is an invalid answer, not a clean result.
  w.setHealth({ covered: ['b'], findings: [], uncovered: [] });
  expect(await w.run('look')).toMatchObject({ outcome: 'failed' });
  expect((await stored()).findings).toEqual([before]);
  w.setHealth({ covered: ['a'], findings: [], uncovered: [] });
  expect(await w.run('look')).toMatchObject({ checks: { health: { cleared: ['a/old'] } } });
  expect((await stored()).findings).toEqual([]);
  expect(w.log().at(-1)).toBe('look a');
});

test('two schedules run the same task in order, and only on a Node that opted in', async () => {
  const w = await taskSetup();
  w.schedule({
    daily: { daily: '12:30', run: [{ input: { tag: 'd' }, task: 'act' }, { task: 'look' }] },
    often: { every: '30m', run: { input: { tag: 'o' }, task: 'act' } },
  });
  await w.connect(true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  await w.checkAt('2027-01-10T12:30:10Z');
  await w.settled(3);
  expect(w.log()).toEqual([]);
  const refused = (await w.entries()) as Run[];
  expect(refused.filter((e) => e.outcome === 'refused')).toHaveLength(2);
  expect(refused.find((e) => e.outcome === 'refused')?.reason).toContain('--allow-scheduled');
  expect(refused.find((e) => e.task === 'look')?.outcome).toBe('skipped');
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T13:00:10Z');
  await w.settled(4);
  expect((await w.entries()).at(-1)).toMatchObject({
    outcome: 'verified',
    trigger: { due: '2027-01-10T13:00:00.000Z', kind: 'schedule', name: 'often' },
  });
  await w.checkAt('2027-01-10T13:00:20Z');
  expect(w.log()).toEqual(['plan ofalse', 'go a {}']);
});

test('a due run waits for the Hub, and its own repeat is skipped', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', ...act } });
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  w.script('a wait');
  const request = w.run('act', { tag: 'mine' });
  await expect.poll(() => w.log().length).toBe(2);
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect(w.run()).rejects.toThrow(/Another refresh or change/u);
  await w.checkAt('2027-01-10T13:00:01Z');
  w.go();
  expect((await request).outcome).toBe('verified');
  await w.settled(2);
  expect((await w.entries()).filter((e) => e.kind === 'schedule')).toMatchObject([
    { first: '2027-01-10T13:00:00.000Z', outcome: 'skipped' },
  ]);
});

test('time missed by a stopped, sleeping or misconfigured Hub is recorded and never run', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', ...act } });
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  await w.stop();
  w.clock.time = Date.parse('2027-01-10T13:31:00Z');
  await w.restart();
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T14:05:00Z');
  const valid = readFileSync(join(w.fleet, 'fleet.json'), 'utf8');
  writeFileSync(join(w.fleet, 'fleet.json'), '{');
  await w.checkAt('2027-01-10T14:30:01Z');
  writeFileSync(join(w.fleet, 'fleet.json'), valid);
  await w.checkAt('2027-01-10T14:40:00Z');
  expect(await w.entries()).toMatchObject([
    { count: 3, outcome: 'missed', reason: 'The Hub was stopped.' },
    { count: 1, outcome: 'missed', reason: expect.stringContaining('too late') },
    { count: 1, outcome: 'missed', reason: expect.stringContaining('workspace was invalid') },
  ]);
  w.disconnect();
  await w.checkAt('2027-01-10T15:00:01Z');
  await w.settled(1);
  expect((await w.entries()).at(-1)).toMatchObject({ kind: 'run', outcome: 'missed' });
  expect(w.log()).toEqual([]);
});

test('a Hub stopped mid-run keeps what it verified, marks the item in flight and repeats nothing', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', run: [{ task: 'act' }, { task: 'look' }] } });
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  w.script('a verified', 'b wait', 'c verified');
  await w.checkAt('2027-01-10T12:30:01Z');
  await expect.poll(() => w.log().length).toBe(3);
  await w.stop();
  await w.restart();
  const [ran, later, ...rest] = await w.entries();
  expect(ran).toMatchObject({
    finishedAt: null,
    outcome: 'uncertain',
    steps: [{ outcome: 'verified' }, { outcome: 'uncertain' }, { outcome: 'unattempted' }],
  });
  expect(later).toMatchObject({ outcome: 'skipped', task: 'look' });
  expect(rest).toEqual([]);
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:31:00Z');
  expect(w.log()).toHaveLength(3);
});

test('an edited schedule drops its waiting run, and invalid schedules reject the workspace', async () => {
  const w = await taskSetup();
  w.schedule({ often: { every: '30m', ...act } });
  await w.connect(true, true, true);
  await w.checkAt('2027-01-10T12:00:10Z');
  w.script('a wait');
  const request = w.run();
  await expect.poll(() => w.log().length).toBe(2);
  await w.checkAt('2027-01-10T12:30:01Z');
  w.schedule({ often: { every: '15m', ...act } });
  w.go();
  await request;
  await expect
    .poll(async () => (await w.entries()).at(-1))
    .toMatchObject({ outcome: 'skipped', reason: expect.stringContaining('changed') });
  for (const bad of [
    { every: '7h' },
    { every: '0m' },
    { daily: '24:00' },
    { daily: '01:00', every: '1h' },
    {},
  ]) {
    w.schedule({ often: { ...bad, ...act } });
    // eslint-disable-next-line no-await-in-loop
    await expect(w.run()).rejects.toThrow();
  }
  w.schedule({ often: { every: '1h', ...act } });
  Object.assign(w.config, { timeZone: 'Nowhere/Town' });
  w.save();
  await expect(w.run()).rejects.toThrow();
});

test('the Agent refuses scheduled work itself and ignores a permission the Hub claims', async () => {
  const w = await taskSetup();
  const code = `export const tasks=async(g,t)=>({kind:'blocked',reason:String(t.allowApply)})`;
  const task = {
    allowApply: true,
    input: {},
    known: {},
    managed: {},
    name: 'act',
    otherGroups: {},
    preview: false,
    settings: {},
  };
  const frame = (schedule: string | null) => ({
    authority: { account: w.account, os: w.host.platform },
    code,
    groups: {},
    id: crypto.randomUUID(),
    revision: 'r',
    task: { ...task, schedule },
  });
  const answer = async (schedule: string | null, ...flags: boolean[]) => {
    const runner = inventoryRunner(w.host, w.account, false, ...flags);
    return JSON.parse(await runner.run(frame(schedule), new AbortController().signal)).result;
  };
  expect(await answer('often', true)).toBeNull();
  expect(await answer('often', false, true)).toBeNull();
  expect(await answer(null)).toEqual({ kind: 'blocked', reason: 'false' });
  expect(await answer('often', true, true)).toEqual({ kind: 'blocked', reason: 'true' });
});

test('the CLI runs a task and reads findings with the same structured results', async () => {
  const w = await taskSetup();
  await w.connect(true, true);
  const cli = async (...argv: string[]) => {
    const process = mockProcess({
      argv: [...argv, '--state', w.state, '--recipe', 'sample'],
    });
    return {
      code: await handspike.run({ process }),
      error: process.stderr.text,
      text: process.stdout.text,
    };
  };
  const ran = await cli('run', '--task', 'act', '--input', '{"tag":"cli"}');
  expect(ran.code, ran.error).toBe(0);
  expect(JSON.parse(ran.text)).toMatchObject({
    entries: [{ input: { tag: 'cli' }, outcome: 'verified' }],
  });
  expect((await cli('run', '--task', 'act', '--input', '{')).code).not.toBe(0);
  await cli('run', '--task', 'look');
  expect(JSON.parse((await cli('findings')).text)).toEqual(await readFindings(w.state, 'sample'));
  expect(existsSync(join(w.state, 'runs-sample.jsonl'))).toBe(true);
});
