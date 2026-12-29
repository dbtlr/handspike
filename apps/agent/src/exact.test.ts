import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { planChanges } from '@handspike/service/operator.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, test } from 'vite-plus/test';

import { exact } from './exact.fixture.js';

const offers = {
  a: { version: '1' },
  b: { version: '1' },
  c: { version: '1' },
  lib: { version: '1' },
};
const unconfirmed = { attribution: 'unconfirmed', outcome: 'verified' };
type World = Awaited<ReturnType<typeof exact>>;

/** Approve a and b. The Node finishes a, and its Agent restarts before the result arrives. */
async function halfDone(...wanted: string[]) {
  const w = await exact(offers, ...(wanted.length ? wanted : ['a', 'b']));
  await w.connect(true, true);
  const { planId } = await w.plan();
  w.on('after-a');
  const request = w.apply(planId);
  await w.reached('after-a');
  await w.disconnect();
  expect((await request).outcome).toBe('owed');
  w.off('after-a');
  return w;
}
const resume = async (w: World) => {
  await w.connect(true, true);
  return w.ended();
};

test('identical work resumes after a disconnect and a Hub restart', async () => {
  const w = await exact(offers, 'a', 'b');
  await w.connect(true, true);
  const { exact: required, planId, steps } = await w.plan();
  expect(required).toBe(true);
  await w.disconnect();
  expect(await w.apply(planId)).toMatchObject({ outcome: 'owed' });
  await w.restart();
  const ended = await resume(w);
  expect(ended).toMatchObject({ outcome: 'verified', steps });
  expect(ended).not.toHaveProperty('needsReview');
  expect(w.actions()).toEqual(['install a', 'install b']);
  expect(w.confirmations()).toEqual([]);
});

test.for<[string, (w: World) => void]>([
  ['only a version', (w) => w.offer({ b: { version: '2' } })],
  ['a new dependency', (w) => w.offer({ b: { needs: ['lib'], version: '1' } })],
  ['another action', (w) => w.install({ b: '0' })],
  ['an action that is no longer proposed', (w) => w.install({ b: '1' })],
  ['the selection', (w) => w.select({ common: ['a', 'b', 'c'] })],
  ['the code', (w) => writeFileSync(w.source, `${w.text}\nexport const edited=1`)],
  ['the recipe to the default', (w) => writeFileSync(w.source, w.withoutConfirm)],
])('nothing runs when %s changed before anything was sent', async ([, change]) => {
  const w = await exact(offers, 'a', 'b');
  await w.connect(true, true);
  const { planId, steps } = await w.plan();
  await w.disconnect();
  await w.apply(planId);
  change(w);
  const ended = await resume(w);
  expect(ended).toMatchObject({ needsReview: true, outcome: 'stale', steps });
  expect(ended.steps.every((step) => step.outcome === 'unattempted')).toBe(true);
  expect(w.actions()).toEqual([]);
});

test('partial progress is confirmed once, and only the rest runs', async () => {
  const w = await halfDone();
  expect(await resume(w)).toMatchObject({
    outcome: 'verified',
    steps: [
      { action: 'install', after: '1', key: 'a', ...unconfirmed },
      { action: 'install', after: '1', key: 'b', outcome: 'verified' },
    ],
  });
  expect((await w.last()).steps[1]).not.toHaveProperty('attribution');
  expect(w.actions()).toEqual(['install a', 'install b']);
  expect(w.managed()).toEqual({
    a: { groups: ['common'], version: '1' },
    b: { groups: ['common'], version: '1' },
  });
  expect(await w.plan()).toMatchObject({ planId: null });
});

test.for<[string, (w: World) => void]>([
  ['only a version', (w) => w.offer({ b: { version: '2' } })],
  ['a new dependency', (w) => w.offer({ b: { needs: ['lib'], version: '1' } })],
  ['another action', (w) => w.install({ a: '1', b: '0' })],
  ['an action that is neither done nor proposed', (w) => w.install({ a: '1', b: '2' })],
  ['an action for a confirmed item', (w) => w.offer({ a: { version: '2' } })],
])('after a lost result, %s stops the rest', async ([name, change]) => {
  const w = await halfDone();
  change(w);
  if (name.includes('neither')) {
    w.offer({ b: { version: '2' } });
  }
  expect(await resume(w)).toMatchObject({
    needsReview: true,
    outcome: 'uncertain',
    steps: [
      { key: 'a', ...unconfirmed },
      { key: 'b', outcome: 'uncertain' },
    ],
  });
  expect(w.actions()).toEqual(['install a']);
  expect(w.managed()).toEqual({ a: { groups: ['common'], version: '1' } });
});

test('a finished transaction needs no second send, and a dependency stays unmanaged', async () => {
  const w = await exact({ ...offers, a: { needs: ['lib'], version: '1' } }, 'a');
  await w.connect(true, true);
  const { planId } = await w.plan();
  w.on('after-lib');
  const request = w.apply(planId);
  await w.reached('after-lib');
  await w.disconnect();
  await request;
  w.off('after-lib');
  expect(await resume(w)).toMatchObject({
    outcome: 'verified',
    steps: [
      { key: 'a', ...unconfirmed },
      { key: 'lib', ...unconfirmed },
    ],
  });
  expect(w.actions()).toEqual(['install a', 'install lib']);
  expect(Object.keys(w.managed())).toEqual(['a']);
});

test('groups edited after the review never decide what a finished step manages', async () => {
  const w = await exact({ ...offers, a: { needs: ['lib'], version: '1' } }, 'a');
  await w.connect(true, true);
  const { planId } = await w.plan();
  w.on('after-lib');
  const request = w.apply(planId);
  await w.reached('after-lib');
  await w.disconnect();
  await request;
  w.off('after-lib');
  w.select({ ops: ['lib'] });
  expect(await resume(w)).toMatchObject({
    needsReview: true,
    outcome: 'verified',
    steps: [
      { key: 'a', ...unconfirmed },
      { key: 'lib', ...unconfirmed },
    ],
  });
  expect(w.managed()).toEqual({});
});

test('a recipe that dropped the callback confirms nothing and ends for review', async () => {
  const w = await halfDone();
  writeFileSync(w.source, w.withoutConfirm);
  expect(await resume(w)).toMatchObject({
    needsReview: true,
    outcome: 'uncertain',
    steps: [{ outcome: 'uncertain' }, { outcome: 'uncertain' }],
  });
  expect(w.actions()).toEqual(['install a']);
});

test('a recipe that gains the callback stops work that was approved without it', async () => {
  const w = await exact(offers, 'a');
  writeFileSync(w.source, w.withoutConfirm);
  await w.connect(true, true);
  const { exact: required, planId } = await w.plan();
  expect(required).toBeUndefined();
  await w.disconnect();
  await w.apply(planId);
  writeFileSync(w.source, w.text);
  w.select({ common: ['a', 'b'] });
  expect(await resume(w)).toMatchObject({ needsReview: true, outcome: 'stale' });
  expect(w.actions()).toEqual([]);
});

test('an unreviewed request changes nothing, and the Hub then knows to give no ID', async () => {
  const w = await exact(offers, 'a');
  const { planId } = await w.plan();
  expect(await w.apply(planId)).toMatchObject({ outcome: 'owed', steps: [] });
  expect(await resume(w)).toMatchObject({ needsReview: true, outcome: 'refused', steps: [] });
  expect(w.actions()).toEqual([]);
  await w.disconnect();
  await w.restart();
  const absent = { exact: true, planId: null, steps: [] };
  expect(await w.plan()).toMatchObject(absent);
  expect(await w.plan(true)).toMatchObject(absent);
  writeFileSync(w.source, w.withoutConfirm);
  const back = await w.plan();
  expect(back.planId).not.toBeNull();
  expect(back).not.toHaveProperty('exact');
});

test('an unreviewed request ends as unchanged when there is nothing to do, and for review when blocked', async () => {
  const quiet = await exact(offers);
  await quiet.apply((await quiet.plan()).planId);
  const unchanged = await resume(quiet);
  expect(unchanged.outcome).toBe('unchanged');
  expect(unchanged).not.toHaveProperty('needsReview');

  const blocked = await exact(offers, 'a');
  await blocked.apply((await blocked.plan()).planId);
  blocked.on('blocked');
  expect(await resume(blocked)).toMatchObject({ needsReview: true, outcome: 'refused' });
});

const stopped = async (w: World, allowApply: boolean) => {
  await w.connect(true, allowApply);
  const ended = await w.ended();
  expect(ended).toMatchObject({
    outcome: 'uncertain',
    steps: [{ key: 'a', ...unconfirmed }, { outcome: 'uncertain' }],
  });
  expect(ended).not.toHaveProperty('needsReview');
  expect(Object.keys(w.managed())).toEqual(['a']);
  expect(w.actions()).toEqual(['install a']);
};
test('a blocked planner or a missing permission keeps what is confirmed and asks for no review', async () => {
  const blocked = await halfDone();
  blocked.on('blocked');
  await stopped(blocked, true);
  await stopped(await halfDone(), false);
});

test('a missing Node definition keeps approved work owed until it is restored', async () => {
  const w = await exact(offers, 'a');
  await w.connect(true, true);
  const { planId } = await w.plan();
  await w.disconnect();
  await w.apply(planId);
  const { nodes } = w.config;
  Object.assign(w.config, { nodes: {} });
  w.save();
  await w.connect(true, true);
  await w.sweep();
  expect(await w.last()).toMatchObject({ outcome: 'owed' });
  Object.assign(w.config, { nodes });
  w.save();
  await w.sweep();
  expect(await w.ended()).toMatchObject({ outcome: 'verified' });
});

test('a changed account ends approved work as stale', async () => {
  const w = await exact(offers, 'a');
  await w.connect(true, true);
  const { planId } = await w.plan();
  await w.disconnect();
  await w.apply(planId);
  w.config.nodes['node-a'].account = 'someone-else';
  w.save();
  expect(await resume(w)).toMatchObject({ needsReview: true, outcome: 'stale' });
  expect(w.actions()).toEqual([]);
});

test('a second lost result ends the apply, and the confirmed step stays verified', async () => {
  const w = await halfDone();
  w.on('hold-b');
  await w.connect(true, true);
  await w.reached('hold-b');
  await w.disconnect();
  w.off('hold-b');
  expect(await resume(w)).toMatchObject({
    outcome: 'uncertain',
    reason: 'The result was lost twice.',
    steps: [
      { key: 'a', ...unconfirmed },
      { key: 'b', outcome: 'uncertain' },
    ],
  });
  expect(w.confirmations()).toHaveLength(1);
});

test('a result that the Agent kept is recorded without a confirmation', async () => {
  const w = await exact(offers, 'a', 'b');
  await w.connect(true, true);
  const { planId } = await w.plan();
  w.on('after-a');
  const request = Promise.allSettled([w.apply(planId)]);
  await w.reached('after-a');
  await w.restartHub();
  await request;
  w.off('after-a');
  const ended = await w.ended();
  expect(ended.outcome).toBe('verified');
  expect(ended.steps.some((step) => step.attribution)).toBe(false);
  expect(w.confirmations()).toEqual([]);
});

test('a Hub that stops while the Node confirms asks again, and one that saved the answer goes on', async () => {
  const w = await halfDone();
  w.on('hold-confirm');
  await w.connect(true, true);
  await w.reached('hold-confirm');
  await w.stop();
  w.off('hold-confirm');
  const path = join(w.state, 'changes-sample.json');
  const [work] = Object.values(JSON.parse(readFileSync(path, 'utf8')).work);
  expect(work).toMatchObject({ lost: { a: 'install', b: 'install' }, sent: null });
  w.on('hold-b');
  await w.restart();
  await w.connect(true, true);
  await w.reached('hold-b');
  await w.stop();
  // The state between saving what is confirmed and sending the rest lasts too short to stop in it.
  const journal = JSON.parse(readFileSync(path, 'utf8'));
  for (const saved of Object.values<{ losses: number; sent: unknown }>(journal.work)) {
    saved.sent = null;
  }
  writeFileSync(path, JSON.stringify(journal));
  w.off('hold-b');
  await w.restart();
  expect(await resume(w)).toMatchObject({
    outcome: 'verified',
    steps: [
      { key: 'a', ...unconfirmed },
      { key: 'b', outcome: 'verified' },
    ],
  });
  expect(w.confirmations()).toEqual(['confirm a,b', 'confirm a,b', 'confirm b']);
  expect(w.actions().filter((line) => line === 'install a')).toHaveLength(1);
});

test('the workspace that changes while the Node confirms stops the rest', async () => {
  const w = await halfDone();
  w.on('hold-confirm');
  await w.connect(true, true);
  await w.reached('hold-confirm');
  w.select({ common: ['a'] });
  w.off('hold-confirm');
  expect(await w.ended()).toMatchObject({ needsReview: true, outcome: 'uncertain' });
  expect(w.actions()).toEqual(['install a']);
  expect(w.managed()).toEqual({});
});

test('cancelling while a result is unknown sends nothing more', async () => {
  const w = await halfDone();
  w.on('hold-confirm');
  await w.connect(true, true);
  await w.reached('hold-confirm');
  const cli = async (...argv: string[]) => {
    const process = mockProcess({ argv: [...argv, '--state', w.state, '--recipe', 'sample'] });
    expect(await handspike.run({ process }), process.stderr.text).toBe(0);
    return JSON.parse(process.stdout.text);
  };
  await cli('cancel', '--id', (await w.last()).planId);
  w.off('hold-confirm');
  await w.idle();
  expect(w.actions()).toEqual(['install a']);
  expect((await cli('history')).entries.at(-1)).toMatchObject({ outcome: 'uncertain' });
});

test('a reviewed removal is confirmed and releases its record', async () => {
  const w = await exact(offers, 'a', 'b');
  await w.connect(true, true);
  await w.apply((await w.plan()).planId);
  w.select({ common: ['b'] });
  const { planId, steps } = await w.plan();
  expect(steps.filter((s) => s.action)).toMatchObject([{ action: 'uninstall', key: 'a' }]);
  w.on('after-a');
  const request = w.apply(planId);
  await w.reached('after-a');
  await w.disconnect();
  await request;
  w.off('after-a');
  const ended = await resume(w);
  expect(ended).toMatchObject({ outcome: 'verified' });
  expect(ended.steps.find((s) => s.key === 'a')).toMatchObject({ after: null, ...unconfirmed });
  expect(Object.keys(w.managed())).toEqual(['b']);
});

test('one fleet plan that learns of exact review gives an absent Node no ID', async () => {
  const w = await exact(offers, 'a');
  Object.assign(w.config.nodes, { 'node-b': { ...w.config.nodes['node-a'] } });
  w.save();
  await w.connect(true, true);
  const { entries } = await planChanges(w.state, 'sample');
  expect(entries[0]).toMatchObject({ exact: true, planId: expect.any(String) });
  const absent = {
    exact: true,
    node: 'node-b',
    planId: null,
    reason: expect.stringContaining('only what was reviewed'),
  };
  expect(entries[1]).toMatchObject(absent);
  expect((await w.history()).at(-1)).toMatchObject(absent);
});

test('a lost unreviewed action stays uncertain when the recipe gains the callback', async () => {
  const w = await exact(offers, 'a');
  writeFileSync(w.source, w.withoutConfirm);
  await w.connect(true, true);
  await w.apply((await w.plan()).planId);
  await w.disconnect();
  w.offer({ a: { version: '2' } });
  await w.apply((await w.plan()).planId);
  w.on('hold-a');
  await w.connect(true, true);
  await w.reached('hold-a');
  await w.disconnect();
  w.off('hold-a');
  // The upgrade never happened, and no plan proposes it any more.
  writeFileSync(w.source, w.text);
  w.offer({ a: { version: '1' } });
  expect(await resume(w)).toMatchObject({
    needsReview: true,
    outcome: 'uncertain',
    steps: [{ action: 'upgrade', outcome: 'uncertain' }],
  });
  expect(w.confirmations()).toEqual([]);
});

test('a planner that follows the order of the managed records resumes', async () => {
  const w = await exact(offers, 'a', 'b');
  writeFileSync(
    w.source,
    w.text.replace(
      '[...new Set([...want,...Object.keys(managed)])].sort()',
      '[...new Set([...Object.keys(managed),...want])]',
    ),
  );
  await w.connect(true, true);
  await w.apply((await w.plan()).planId);
  w.offer({ a: { version: '2' }, b: { version: '2' } });
  const { planId } = await w.plan();
  w.on('after-a');
  const request = w.apply(planId);
  await w.reached('after-a');
  await w.disconnect();
  await request;
  w.off('after-a');
  expect(await resume(w)).toMatchObject({ outcome: 'verified' });
  expect(w.actions().slice(2)).toEqual(['upgrade a', 'upgrade b']);
});

test('code edited after a lost result runs nothing, although the same steps are left', async () => {
  const w = await exact(offers, 'a', 'b');
  await w.connect(true, true);
  const { planId } = await w.plan();
  w.on('hold-a');
  const request = w.apply(planId);
  await w.reached('hold-a');
  await w.disconnect();
  await request;
  w.off('hold-a');
  writeFileSync(w.source, `${w.text}\nexport const edited=1`);
  expect(await resume(w)).toMatchObject({ needsReview: true, outcome: 'uncertain' });
  expect(w.actions()).toEqual([]);
});
