import { chmodSync, rmSync } from 'node:fs';

import { platform } from '@handspike/api/inventory.js';
import type { InventoryCommand } from '@handspike/api/inventory.js';
import { buildRecipe } from '@handspike/hub/src/fleet.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { withdraw } from './approvals.js';
import { privilegedSetup } from './privileged.fixture.js';
import { answerPrivileged } from './privileged.js';

type Setup = Awaited<ReturnType<typeof privilegedSetup>>;
const reasonOf = (attempt: { reason?: string | undefined }) => attempt.reason ?? '';
const ended = async (w: Setup) => {
  await expect
    .poll(async () => (await w.history()).entries.findLast((e) => e.kind === 'apply')?.outcome, {
      timeout: 15_000,
    })
    .not.toBe('owed');
  return (await w.history()).entries.filter((e) => e.kind === 'apply');
};

test('only the approved bundle can act, and an edited input needs review but no approval', async () => {
  const w = await privilegedSetup();
  await w.connectAgent();
  const refused = await w.preview();
  expect(refused).toMatchObject({ planId: null, steps: [{ action: 'write', privileged: true }] });
  expect(reasonOf(refused)).toContain(await w.digestNow());
  await w.allow('write');
  const first = await w.preview();
  w.label('beta');
  expect((await w.apply(first.planId)).outcome).toBe('stale');
  expect(w.log()).toEqual([]);
  expect(await w.apply((await w.preview()).planId)).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'write', after: 'one', privileged: true }],
  });
  expect(w.log()).toEqual(['write a one']);
});

test('a changed dependency needs a new approval, also for work owed to a Node that was away', async () => {
  const w = await privilegedSetup();
  await w.connectAgent();
  await w.allow('write');
  const before = await w.digestNow();
  await w.disconnect();
  expect((await w.apply((await w.preview()).planId)).outcome).toBe('owed');
  w.library('two');
  expect(await w.digestNow()).not.toBe(before);
  await w.connectAgent();
  const [attempt] = await ended(w);
  expect(attempt).toMatchObject({ outcome: 'refused' });
  expect(reasonOf(attempt!)).toContain(await w.digestNow());
  expect(await w.preview()).toMatchObject({ planId: null });
  expect(w.log()).toEqual([]);
  await w.allow('write');
  expect((await w.apply((await w.preview()).planId)).outcome).toBe('verified');
  expect(w.log()).toEqual(['write a two']);
});

test('a withdrawn approval stops an apply that was already reviewed', async () => {
  const w = await privilegedSetup();
  await w.connectAgent();
  await w.allow('write');
  const { planId } = await w.preview();
  withdraw(w.paths, 'sample');
  const attempt = await w.apply(planId);
  expect(attempt).toMatchObject({ outcome: 'refused', steps: [{ outcome: 'unattempted' }] });
  expect(reasonOf(attempt)).toContain('has not approved');
  expect(w.log()).toEqual([]);
});

test('every action of a mixed apply needs approval, because all of them run as root', async () => {
  const w = await privilegedSetup();
  w.label('mixed');
  await w.connectAgent();
  await w.allow('write');
  const refused = await w.preview();
  expect(refused).toMatchObject({ planId: null, steps: [{ key: 'a' }, { key: 'b' }] });
  expect(reasonOf(refused)).toMatch(/not for: note/u);
  await w.allow('write', 'note');
  expect((await w.apply((await w.preview()).planId)).outcome).toBe('verified');
  expect(w.log()).toEqual(['write a one', 'note b one']);
});

test('a change outlives its Agent, runs once, and the next Agent reports its result', async () => {
  const w = await privilegedSetup();
  w.label('wait');
  await w.connectAgent();
  await w.allow('write');
  const request = w.apply((await w.preview()).planId);
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  expect((await request).outcome).toBe('owed');
  await w.connectAgent();
  // The Hub must wait for the change instead of planning beside it.
  await Bun.sleep(700);
  expect((await w.history()).entries.at(-1)).toMatchObject({ outcome: 'owed' });
  w.go();
  expect(await ended(w)).toMatchObject([
    { outcome: 'verified', steps: [{ action: 'write', after: 'one', outcome: 'verified' }] },
  ]);
  expect(w.log()).toEqual(['write a one']);
});

test('a change that ended while no Agent ran is reported by the next one', async () => {
  const w = await privilegedSetup();
  w.label('wait');
  await w.connectAgent();
  await w.allow('write');
  const request = w.apply((await w.preview()).planId);
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  await request;
  w.go();
  await expect.poll(w.saved).toBe(true);
  // The result of a change that ran is not subject to a later withdrawal.
  withdraw(w.paths, 'sample');
  await w.connectAgent();
  expect(await ended(w)).toMatchObject([{ outcome: 'verified', steps: [{ after: 'one' }] }]);
  expect(w.log()).toHaveLength(1);
});

test('a lost result is confirmed without root, and what is left still needs the approval', async () => {
  const w = await privilegedSetup({ confirms: true });
  w.label('both wait');
  await w.connectAgent();
  await w.allow('write');
  const request = w.apply((await w.preview()).planId);
  await expect.poll(w.log).toEqual(['write a one']);
  await w.disconnect();
  await request;
  await w.crash();
  withdraw(w.paths, 'sample');
  await w.connectAgent();
  const [attempt] = await ended(w);
  expect(attempt).toMatchObject({
    steps: [
      { after: 'seen', attribution: 'unconfirmed', key: 'a', outcome: 'verified' },
      { key: 'b' },
    ],
  });
  expect(reasonOf(attempt!)).toContain('has not approved');
  expect(w.log()).toEqual(['write a one']);
  // The confirmed step stays recorded, so the next review holds only the other one.
  w.go();
  await w.allow('write');
  const next = await w.preview();
  expect(next.steps).toMatchObject([{ action: null, key: 'a' }, { action: 'write' }]);
  expect((await w.apply(next.planId)).outcome).toBe('verified');
  expect(w.log()).toEqual(['write a one', 'write b one']);
});

test('an Agent that shares its account with recipes offers no plan for a privileged step', async () => {
  const w = await privilegedSetup();
  await w.allow('write');
  await w.connectAgent({ shared: true });
  const refused = await w.preview();
  expect(refused.planId).toBeNull();
  expect(reasonOf(refused)).toContain('account of its own');
});

test('an Agent back without the account switch still reports a change that runs', async () => {
  const w = await privilegedSetup();
  w.label('wait');
  await w.connectAgent();
  await w.allow('write');
  const request = w.apply((await w.preview()).planId);
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  await request;
  await w.connectAgent({ sudo: false });
  await Bun.sleep(500);
  expect((await w.history()).entries.at(-1)).toMatchObject({ outcome: 'owed' });
  w.go();
  expect(await ended(w)).toMatchObject([{ outcome: 'verified', steps: [{ after: 'one' }] }]);
  expect(w.log()).toHaveLength(1);
});

test('an owed change runs as root when it is what the review showed, and only then', async () => {
  const w = await privilegedSetup();
  await w.connectAgent();
  await w.allow('write', 'note');
  const owe = async () => {
    const { planId } = await w.preview();
    await w.disconnect();
    expect((await w.apply(planId)).outcome).toBe('owed');
  };
  await owe();
  await w.connectAgent();
  expect((await ended(w)).at(-1)).toMatchObject({ outcome: 'verified' });
  expect(w.log()).toEqual(['write a one']);
  // A step without a mark joins the reviewed one, and would run as root unseen.
  w.label('beta');
  await owe();
  w.addNote();
  await w.connectAgent();
  const review = { needsReview: true, reason: expect.stringMatching(/only as it was reviewed/u) };
  expect((await ended(w)).at(-1)).toMatchObject({ outcome: 'stale', ...review });
  // Nothing was reviewed, because the Node was away already.
  await w.disconnect();
  await owe();
  await w.connectAgent();
  expect((await ended(w)).at(-1)).toMatchObject({ outcome: 'refused', ...review });
  expect(w.log()).toHaveLength(1);
});

test('an edit that no step shows still needs a new review before it can act as root', async () => {
  const w = await privilegedSetup();
  w.hideLabel();
  await w.connectAgent();
  await w.allow('write');
  const { planId, steps } = await w.preview();
  await w.disconnect();
  expect((await w.apply(planId)).outcome).toBe('owed');
  w.label('edited');
  await w.connectAgent();
  expect((await ended(w)).at(-1)).toMatchObject({ needsReview: true, outcome: 'stale' });
  expect(w.log()).toEqual([]);
  expect((await w.preview()).steps).toEqual(steps);
});

test.each([true, false])(
  'the rest of a privileged change never runs under the recipe account (confirms: %s)',
  async (confirms) => {
    const w = await privilegedSetup({ confirms });
    w.label('mixed wait');
    await w.connectAgent();
    await w.allow('write', 'note');
    const request = w.apply((await w.preview()).planId);
    await expect.poll(w.log).toEqual(['write a one']);
    await w.disconnect();
    await request;
    await w.crash();
    if (!confirms) {
      w.finish('a');
    }
    withdraw(w.paths, 'sample');
    w.go();
    await w.connectAgent();
    expect((await ended(w)).at(-1)).toMatchObject({ needsReview: true, outcome: 'uncertain' });
    expect(w.log()).toEqual(['write a one']);
  },
);

test('an Agent without its recipe account leaves a change that runs owed', async () => {
  const w = await privilegedSetup();
  w.label('wait');
  await w.connectAgent();
  await w.allow('write');
  const request = w.apply((await w.preview()).planId);
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  await request;
  await w.connect(false);
  await Bun.sleep(500);
  expect((await w.history()).entries.at(-1)).toMatchObject({ outcome: 'owed' });
  w.go();
  await w.connectAgent();
  expect(await ended(w)).toMatchObject([{ outcome: 'verified', steps: [{ after: 'one' }] }]);
  expect(w.log()).toHaveLength(1);
});

test('a Node without a private helper refuses, and never falls back to the recipe account', async () => {
  const w = await privilegedSetup();
  await w.connectAgent();
  await w.allow('write');
  const { planId } = await w.preview();
  chmodSync(w.paths.socket, 0o666);
  expect(await w.preview()).toMatchObject({
    planId: null,
    reason: expect.stringMatching(/alone/u),
  });
  chmodSync(w.paths.socket, 0o600);
  const again = await w.preview();
  expect(again.planId).not.toBe(planId);
  rmSync(w.paths.socket);
  const attempt = await w.apply(again.planId);
  expect(attempt).toMatchObject({ outcome: 'refused' });
  expect(reasonOf(attempt)).toContain('no root helper');
  expect(await w.preview()).toMatchObject({ planId: null });
  await w.connect(true, true);
  expect(reasonOf(await w.preview())).toContain('account of its own');
  expect(w.log()).toEqual([]);
});

const kinds = z.object({
  result: z.object({ kind: z.string(), reason: z.string().optional() }).nullable(),
});

test('the helper itself refuses what the Agent should never send', async () => {
  const w = await privilegedSetup();
  await w.allow('write');
  const code = await buildRecipe(w, 'sample');
  const steps = [
    { action: 'write', before: null, key: 'a', privileged: true as const, reason: 'alpha' },
  ];
  const change = { handBack: false, managed: {}, reviewed: steps };
  const request: InventoryCommand = {
    authority: { account: 'recipes', os: platform.parse(w.privilegedHost.platform) },
    change,
    code,
    groups: { common: { label: 'alpha' } },
    id: crypto.randomUUID(),
    revision: 'r',
  };
  const never = new AbortController().signal;
  const ask = async (edit: Partial<InventoryCommand>, host = w.privilegedHost) => {
    const raw = JSON.stringify({ ...request, ...edit });
    return kinds.parse(
      JSON.parse(await answerPrivileged(host, { account: 'recipes', paths: w.paths }, raw, never)),
    ).result;
  };
  const onlyReviewed = { kind: 'blocked', reason: expect.stringMatching(/Only a reviewed apply/u) };
  // An inventory, a preview, and an apply without the mark.
  expect(await ask({ change: undefined })).toMatchObject(onlyReviewed);
  expect(await ask({ change: { ...change, reviewed: undefined } })).toMatchObject(onlyReviewed);
  const unmarked = [{ ...steps[0]!, privileged: undefined }];
  expect(await ask({ change: { ...change, reviewed: unmarked } })).toMatchObject(onlyReviewed);
  // Other code, whatever revision the Hub claims.
  expect(await ask({ code: `${code} ` })).toMatchObject({
    reason: expect.stringMatching(/has not approved/u),
  });
  // Steps that the approved planner does not produce.
  const forged = [{ ...steps[0]!, key: 'z' }];
  expect(await ask({ change: { ...change, reviewed: forged } })).toMatchObject({ kind: 'stale' });
  // The account that runs recipes owns the socket, or others can open it.
  const shared = { ...w.privilegedHost };
  shared.spawn = (name, args, options) =>
    name === '/usr/bin/id'
      ? w.host.spawn('/bin/echo', [String(w.paths.owner)], options)
      : w.host.spawn(name, args, options);
  const reachable = {
    kind: 'blocked',
    reason: expect.stringMatching(/can reach the root helper/u),
  };
  expect(await ask({}, shared)).toMatchObject(reachable);
  // A process of that account names another one.
  const authority = { ...request.authority, account: 'other' };
  const named = { kind: 'blocked', reason: expect.stringMatching(/names another recipe account/u) };
  expect(await ask({ authority }, shared)).toMatchObject(named);
  expect(await ask({ authority })).toMatchObject(named);
  chmodSync(w.paths.socket, 0o660);
  expect(await ask({})).toMatchObject(reachable);
  chmodSync(w.paths.socket, 0o600);
  const lock = takeExclusiveLock(`${w.paths.held}/lock`)!;
  expect(await ask({})).toMatchObject({
    kind: 'blocked',
    reason: expect.stringMatching(/Another privileged change/u),
  });
  lock.release();
  expect(w.log()).toEqual([]);
  // The same request passes once nothing is wrong with it, so the refusals above mean something.
  expect(await ask({})).toMatchObject({ kind: 'applied' });
  expect(w.log()).toEqual(['write a one']);
});
