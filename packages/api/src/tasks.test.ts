import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { defineTasks } from './recipe.js';
import type { ItemResult } from './recipe.js';
import { items } from './tasks.js';
import type { TaskRequest } from './tasks.js';

const calls: string[] = [];
const named: boolean[] = [];
let answer: ItemResult<{ version: string }> = { after: '2', outcome: 'verified' };
let checked: string[] = [];
const run = defineTasks({
  input: z.strictObject({ label: z.string() }),
  settings: z.strictObject({ deep: z.boolean().default(false) }),
  state: z.strictObject({ version: z.string() }),
  tasks: {
    inspect: {
      input: z.strictObject({}),
      async inspect({ known, settings }) {
        calls.push(`inspect ${known.health?.join(',')} ${settings.deep}`);
        return {
          health: {
            covered: checked,
            findings: [{ id: 'old', message: 'Old.', severity: 'warning', subject: 'a' }],
            outcome: 'complete',
            uncovered: [],
          },
        };
      },
    },
    update: {
      async apply(item, context, input) {
        calls.push(`apply ${item.key} ${input.name}`);
        return answer;
      },
      input: z.strictObject({ name: z.string().default('all') }),
      async plan(context, input) {
        calls.push(`plan ${context.preview} ${context.otherGroups.join(',')}`);
        named.push(context.scheduleNamesNode);
        if (input.name === 'boom') {
          throw new Error('private detail');
        }
        if (input.name === 'found' || input.name === 'claimed') {
          const key = input.name === 'found' ? 'a' : 'b';
          return [{ action: null, before: '2', key, reason: 'done', state: { version: '2' } }];
        }
        return input.name === 'none'
          ? { blocked: 'Nothing here.' }
          : [{ action: 'upgrade', before: '1', key: 'a', reason: input.name }];
      },
    },
  },
});
const request: TaskRequest = {
  allowApply: true,
  input: {},
  known: {},
  managed: { a: { version: '1' } },
  name: 'update',
  otherGroups: { spare: { label: 'x' } },
  preview: false,
  schedule: null,
  settings: {},
};
const groups = { common: { label: 'x' } };
const item = { action: 'upgrade', before: '1', key: 'a', reason: 'all' };

test('a planner runs only with the Agent’s own permission, except for a preview', async () => {
  calls.length = 0;
  expect(await run(groups, { ...request, allowApply: false })).toMatchObject({
    kind: 'blocked',
    reason: expect.stringContaining('--allow-apply'),
  });
  expect(calls).toEqual([]);
  expect(await run(groups, { ...request, allowApply: false, preview: true })).toEqual({
    items: [item],
    kind: 'items',
  });
  expect(calls).toEqual(['plan true spare']);
});

test('a bad request is blocked and a bad workspace is invalid, without quoting either', async () => {
  for (const [kind, change] of [
    ['blocked', { name: 'toString' }],
    ['blocked', { input: { secret: 'x' } }],
    ['invalid', { settings: { secret: 'x' } }],
    ['invalid', { otherGroups: { spare: { secret: 'x' } } }],
    ['invalid', { managed: { a: { secret: 'x' } } }],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    const reply = await run(groups, { ...request, ...change });
    expect(reply.kind).toBe(kind);
    expect(JSON.stringify(reply)).not.toContain('secret');
  }
  expect(await run(groups, { ...request, input: { name: 'none' } })).toEqual({
    kind: 'blocked',
    reason: 'Nothing here.',
  });
  await expect(run(groups, { ...request, input: { name: 'boom' } })).rejects.toThrow();
});

async function act(result: typeof answer) {
  answer = result;
  return run(groups, { ...request, item });
}
test('an action can update a managed record but never add or release one', async () => {
  const moved = { after: '2', before: '1', key: 'b' };
  const state = { version: '2' };
  expect(await act({ after: '2', also: [moved], outcome: 'verified', state })).toEqual({
    kind: 'acted',
    result: { after: '2', also: [moved], outcome: 'verified', state },
  });
  const uncertain = { kind: 'acted', result: { outcome: 'uncertain' } };
  for (const result of [
    { after: '2', outcome: 'verified', state: null },
    { after: '2', outcome: 'verified', state: { version: 2 } },
    { after: '2', also: [{ ...moved, state }], outcome: 'verified' },
    { outcome: 'failed', reason: '' },
  ]) {
    // eslint-disable-next-line no-await-in-loop
    expect(await act(result as unknown as typeof answer)).toMatchObject(uncertain);
  }
});

test('an inspection accounts for every known subject and has no preview', async () => {
  const inspect = { ...request, allowApply: false, name: 'inspect' };
  checked = ['a'];
  expect(await run(groups, { ...inspect, settings: { deep: true } })).toMatchObject({
    checks: { health: { covered: ['a'], findings: [{ id: 'old' }] } },
    kind: 'checks',
  });
  expect(calls.at(-1)).toBe('inspect undefined true');
  await expect(run(groups, { ...inspect, known: { health: ['gone'] } })).rejects.toThrow();
  checked = [];
  await expect(run(groups, inspect)).rejects.toThrow();
  expect(await run(groups, { ...inspect, preview: true })).toMatchObject({ kind: 'blocked' });
});

test('an item that needs nothing can carry its record, but never one for an unmanaged item', async () => {
  const found = await run(groups, { ...request, input: { name: 'found' } });
  expect(found).toMatchObject({ items: [{ key: 'a', state: { version: '2' } }] });
  await expect(run(groups, { ...request, input: { name: 'claimed' } })).rejects.toThrow();
});

test('an item runs neither an inspection nor a preview', async () => {
  calls.length = 0;
  const refused = { kind: 'blocked', reason: expect.stringMatching(/item/u) };
  expect(await run(groups, { ...request, item, name: 'inspect' })).toMatchObject(refused);
  expect(await run(groups, { ...request, item, preview: true })).toMatchObject(refused);
  expect(calls).toEqual([]);
});

test('only an item with an action can need root', () => {
  const marked = { ...item, privileged: true };
  expect(items.safeParse([marked]).success).toBe(true);
  expect(items.safeParse([{ ...marked, action: null }]).success).toBe(false);
});

test('an action learns how long it may still wait before it starts', async () => {
  let left = 0;
  const timed = defineTasks({
    input: z.strictObject({}),
    settings: z.strictObject({}),
    state: z.string(),
    tasks: {
      act: {
        async apply(_item, _context, _input, { startWithin }) {
          left = startWithin;
          return { after: null, outcome: 'verified' };
        },
        input: z.strictObject({}),
        plan: async () => [],
      },
    },
  });
  const asked = { ...request, item, managed: {}, name: 'act', otherGroups: {} };
  await timed({}, asked, { startWithin: 60_000 });
  expect(left).toBeGreaterThan(50_000);
  expect(left).toBeLessThanOrEqual(60_000);
});

test('a recipe learns that a schedule names the Node only from a request that says so', async () => {
  named.length = 0;
  for (const change of [
    {},
    { schedule: 'nightly' },
    { schedule: 'nightly', scheduleNamesNode: true },
    // A request by an operator has no schedule that could name the Node.
    { scheduleNamesNode: true },
  ] as const) {
    // eslint-disable-next-line no-await-in-loop
    await run({}, { ...request, ...change });
  }
  expect(named).toEqual([false, false, true, false]);
});
