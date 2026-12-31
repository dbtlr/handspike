import { platform } from '@handspike/api/inventory.js';
import { buildRecipe } from '@handspike/hub/src/fleet.js';
import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { withdraw } from './approvals.js';
import { privilegedTaskSetup } from './privileged.fixture.js';
import { answerPrivileged } from './privileged.js';
import { secondsUp } from './root-helper.js';

test('a task acts as root only once root approved it by name', async () => {
  const w = await privilegedTaskSetup();
  w.items('a upgrade!', 'b clean');
  await w.connectAgent();
  await w.allow('upgrade');
  const refused = {
    outcome: 'refused',
    reason: expect.stringMatching(/not for the task update/u),
    steps: [],
  };
  expect(await w.run(true)).toMatchObject(refused);
  expect(await w.run()).toMatchObject(refused);
  expect((await w.run()).reason).toContain(await w.digestNow());
  expect(w.log()).toEqual([]);
  expect(w.helperAsked()).toBe(0);
  await w.allowTasks(['upgrade'], ['update']);
  expect(await w.run(true)).toMatchObject({
    outcome: 'planned',
    steps: [{ key: 'a', privileged: true, proposed: 'new' }, { key: 'b' }],
  });
  expect(w.helperAsked()).toBe(0);
  expect(await w.run()).toMatchObject({
    outcome: 'verified',
    steps: [{ action: 'upgrade', privileged: true }, { action: 'clean' }],
  });
  // The action without the mark stays under the recipe account.
  expect(w.helperAsked()).toBe(1);
  expect(w.log()).toEqual(['upgrade a', 'clean b']);
});

test('a withdrawn approval fails the marked actions that are left, and the others go on', async () => {
  const w = await privilegedTaskSetup();
  w.items('a wait!', 'b upgrade!', 'c clean');
  await w.connectAgent();
  await w.allowTasks(['upgrade', 'wait'], ['update']);
  const request = w.run();
  await expect.poll(w.log).toEqual(['wait a']);
  withdraw(w.paths, 'sample');
  w.go();
  expect(await request).toMatchObject({
    outcome: 'partial',
    steps: [
      { key: 'a', outcome: 'verified' },
      { key: 'b', outcome: 'failed', reasonForOutcome: expect.stringMatching(/not approved/u) },
      { key: 'c', outcome: 'verified' },
    ],
  });
  expect(w.log()).toEqual(['wait a', 'clean c']);
});

test('an action outlives its Agent, runs once, and the next Agent reports its result', async () => {
  const w = await privilegedTaskSetup();
  w.items('a wait!');
  await w.connectAgent();
  await w.allowTasks(['wait'], ['update']);
  const request = w.run();
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  expect((await request).outcome).toBe('owed');
  await w.connectAgent();
  await Bun.sleep(700);
  expect(await w.last()).toMatchObject({ outcome: 'owed' });
  // The task plans again after the interruption, and finds nothing left to do.
  w.items('a quiet');
  w.go();
  const run = await w.ended();
  expect(run).toMatchObject({ outcome: 'verified', steps: [{ key: 'a', outcome: 'verified' }] });
  // It is the result of the action itself, and not what a new plan found.
  expect(run).toMatchObject({ steps: [{ after: { startWithin: expect.any(Number) } }] });
  expect(w.log()).toEqual(['wait a']);
});

test('an action that the helper reported as unknown never starts late', async () => {
  const w = await privilegedTaskSetup();
  await w.connectAgent();
  await w.allowTasks(['upgrade'], ['update']);
  const helper = w.holdHelper();
  const request = w.run();
  await helper.entered;
  await w.disconnect();
  await request;
  await w.connectAgent();
  expect(await w.ended()).toMatchObject({
    outcome: 'verified',
    steps: [{ reasonForOutcome: expect.stringMatching(/its result was lost/u) }],
  });
  helper.release();
  await w.helperIdle();
  expect(w.log()).toEqual(['upgrade a']);
});

test('after an interruption a withdrawn approval ends the run before anything else acts', async () => {
  const w = await privilegedTaskSetup();
  w.items('a wait!', 'b upgrade!', 'c clean');
  await w.connectAgent();
  await w.allowTasks(['upgrade', 'wait'], ['update']);
  const request = w.run();
  await expect.poll(w.log).toHaveLength(1);
  await w.disconnect();
  await request;
  await w.crash();
  withdraw(w.paths, 'sample');
  w.items('a quiet', 'b upgrade!', 'c clean');
  await w.connectAgent();
  expect(await w.ended()).toMatchObject({
    outcome: 'uncertain',
    reason: expect.stringMatching(/not approved/u),
    steps: [
      { key: 'a', outcome: 'uncertain' },
      { key: 'b', outcome: 'unattempted' },
      { key: 'c', outcome: 'unattempted' },
    ],
  });
  expect(w.log()).toEqual(['wait a']);
});

test('an action waits for the programs of the last one instead of failing', async () => {
  const w = await privilegedTaskSetup();
  w.items('a wait!', 'b upgrade!');
  await w.connectAgent();
  await w.allowTasks(['upgrade', 'wait'], ['update']);
  const request = w.run();
  await expect.poll(w.log).toHaveLength(1);
  const left = await w.service.stubborn();
  w.go();
  await expect.poll(w.helperAsked).toBe(2);
  await Bun.sleep(500);
  expect(w.log()).toEqual(['wait a']);
  left.kill('SIGKILL');
  expect(await request).toMatchObject({
    outcome: 'verified',
    steps: [{ key: 'a' }, { key: 'b', outcome: 'verified' }],
  });
});

const result = z.object({
  result: z.object({ kind: z.string(), reason: z.string().optional() }).nullable(),
});

test('the helper takes one marked action of a task and nothing else of it', async () => {
  const w = await privilegedTaskSetup();
  await w.allowTasks(['upgrade'], ['update', 'look']);
  const item = {
    action: 'upgrade' as string | null,
    before: 'old',
    key: 'a',
    privileged: true as const,
    reason: 'offered',
  };
  const task = {
    allowApply: true,
    input: {},
    item,
    known: {},
    managed: {},
    name: 'update',
    otherGroups: {},
    preview: false,
    schedule: null,
    settings: {},
  };
  const code = await buildRecipe(w, 'sample');
  const ask = async (edit: object, seconds = 60, more: object = {}) => {
    const request = {
      authority: { account: 'recipes', os: platform.parse(w.privilegedHost.platform) },
      code,
      deadline: secondsUp() + seconds,
      groups: { common: { label: 'alpha' } },
      id: crypto.randomUUID(),
      revision: 'r',
      task: { ...task, ...edit },
      ...more,
    };
    const helper = { account: 'recipes', graceMs: 300, paths: w.paths, unit: w.service.unit };
    const never = new AbortController().signal;
    return result.parse(
      JSON.parse(await answerPrivileged(w.privilegedHost, helper, JSON.stringify(request), never)),
    ).result;
  };
  const refused = { kind: 'blocked', reason: expect.stringMatching(/can run as root/u) };
  expect(await ask({ item: undefined })).toMatchObject(refused);
  expect(await ask({ item: { ...item, privileged: undefined } })).toMatchObject(refused);
  expect(await ask({ item: { ...item, action: null } })).toMatchObject(refused);
  expect(await ask({ preview: true })).toMatchObject(refused);
  const reviewed = [{ ...item }];
  const change = { change: { handBack: false, managed: {}, reviewed } };
  expect(await ask({}, 60, change)).toMatchObject(refused);
  // The approval cannot tell an inspection from an action, so the recipe helper refuses it.
  expect(await ask({ name: 'look' })).toMatchObject({ kind: 'blocked' });
  expect(await ask({ name: 'other' })).toMatchObject({
    reason: expect.stringMatching(/not for the task other/u),
  });
  expect(w.log()).toEqual([]);
  expect(await ask({})).toMatchObject({ kind: 'acted' });
  expect(w.log()).toEqual(['upgrade a']);
  // It waits for the programs of the last change only as long as it may still start.
  await w.service.stubborn();
  expect(await ask({}, 2.5)).toMatchObject({
    kind: 'blocked',
    reason: expect.stringMatching(/last privileged change/u),
  });
  expect(w.log()).toHaveLength(1);
});
