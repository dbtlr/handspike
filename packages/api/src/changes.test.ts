import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { steps as stepList } from './changes.js';
import { defineChanges } from './recipe.js';
import type { Step } from './recipe.js';

const before = { installed: true, version: '1' };
const keep = { action: null, before, key: 'kept', reason: 'common' };
const install = { action: 'add', before: null, key: 'new', reason: 'tools' };
const remove = { action: 'drop', before, key: 'old', reason: 'withdrawn' };
const steps = [keep, install, remove, { ...install, key: 'later' }];
const groups = { tools: 1 };
const request = { handBack: false, managed: { old: 'existing' } };

function fixture() {
  const calls: string[] = [];
  const run = defineChanges({
    async apply(step, context) {
      calls.push(step.key);
      if (step.key === 'old') {
        throw new Error('private diagnostic');
      }
      return { after: context.groups.tools!, outcome: 'verified', state: context.managed.old! };
    },
    input: z.number(),
    async plan(context) {
      if (context.handBack) {
        return { blocked: 'Cannot release' };
      }
      return steps;
    },
    state: z.string(),
  });
  return { calls, run };
}

test('preview validates groups and prior records and never invokes an action', async () => {
  const { calls, run } = fixture();
  expect(await run(groups, request)).toEqual({ kind: 'planned', steps });
  expect(await run(groups, { ...request, handBack: true })).toEqual({
    kind: 'blocked',
    reason: 'Cannot release',
  });
  const invalid = { kind: 'invalid' };
  expect(await run({ tools: 'invalid' }, request)).toMatchObject(invalid);
  expect(await run(groups, { ...request, managed: { old: 1 } })).toMatchObject(invalid);
  expect(calls).toEqual([]);
});
test('any change to the ordered plan, including an explanation or a kept item, prevents all work', async () => {
  const { calls, run } = fixture();
  const changed = [
    steps.toReversed(),
    [{ ...keep, reason: 'new' }, ...steps.slice(1)],
    [{ ...keep, before: null }, ...steps.slice(1)],
  ];
  const replies = await Promise.all(
    changed.map((reviewed) => run(groups, { ...request, reviewed })),
  );
  expect(replies.every((r) => r.kind === 'stale')).toBe(true);
  expect(calls).toEqual([]);
});
test('a thrown step preserves prior verified changes and stops before subsequent work', async () => {
  const { calls, run } = fixture();
  const result = await run(groups, { ...request, reviewed: steps });
  expect(calls).toEqual(['new', 'old']);
  expect(result).toMatchObject({
    kind: 'applied',
    results: [
      { after: 1, key: 'new', outcome: 'verified', state: 'existing' },
      { key: 'old', outcome: 'uncertain' },
    ],
  });
  expect(JSON.stringify(result)).not.toContain('private diagnostic');
});

test('verified state round trips as JSON input, including transforms and omitted fields', async () => {
  const schema = z.strictObject({
    pin: z.string().optional(),
    version: z.string().transform(Number),
  });
  const run = defineChanges({
    async apply() {
      return { after: true, outcome: 'verified', state: { pin: undefined, version: '1' } };
    },
    input: z.any(),
    async plan({ managed }) {
      return [{ ...install, action: managed.new?.version === 1 ? null : 'add' }];
    },
    state: schema,
  });
  const result = await run({}, { handBack: false, managed: {}, reviewed: [install] });
  if (result.kind !== 'applied' || result.results[0]?.outcome !== 'verified') {
    throw new Error('Expected verified state');
  }
  const { state } = result.results[0];
  expect(state).toStrictEqual({ version: '1' });
  expect(await run({}, { handBack: false, managed: { new: state } })).toMatchObject({
    steps: [{ action: null }],
  });
});
test('state that fails validation after JSON conversion is uncertain', async () => {
  const run = defineChanges({
    async apply() {
      return { after: true, outcome: 'verified', state: [undefined] };
    },
    input: z.any(),
    async plan() {
      return [install];
    },
    state: z.array(z.string().optional()),
  });
  expect(await run({}, { handBack: false, managed: {}, reviewed: [install] })).toMatchObject({
    results: [{ outcome: 'uncertain' }],
  });
});

test('a proposed value is part of the review, and a blocked plan can show its steps', async () => {
  let version = '2';
  const calls: string[] = [];
  const run = defineChanges({
    async apply(step) {
      calls.push(step.key);
      return { after: true, outcome: 'verified', state: null };
    },
    input: z.any(),
    async plan({ handBack }) {
      const proposed: Step[] = [
        { ...install, proposed: { version } },
        { ...keep, proposed: undefined },
      ];
      return handBack ? { blocked: 'Not allowed', steps: proposed } : proposed;
    },
    state: z.any(),
  });
  const review = { handBack: false, managed: {} };
  const planned = await run({}, review);
  expect(planned).toStrictEqual({
    kind: 'planned',
    steps: [{ ...install, proposed: { version: '2' } }, keep],
  });
  const reviewed = planned.kind === 'planned' ? planned.steps : [];
  version = '3';
  expect(await run({}, { ...review, reviewed })).toEqual({ kind: 'stale' });
  version = '2';
  expect(await run({}, { ...review, handBack: true, reviewed })).toStrictEqual({
    kind: 'blocked',
    reason: 'Not allowed',
    steps: reviewed,
  });
  expect(calls).toEqual([]);
  expect(await run({}, { ...review, reviewed })).toMatchObject({ kind: 'applied' });
  expect(calls).toEqual(['new']);
});

test.each([
  ['a number that JSON cannot hold', { size: Number.NaN }],
  ['a date', new Date(0)],
  ['a nested field without a value', { version: undefined }],
])('a step with %s is refused, never converted', async (_case, value) => {
  for (const field of ['before', 'proposed'] as const) {
    const run = defineChanges({
      async apply() {
        return { after: true, outcome: 'verified', state: null };
      },
      input: z.any(),
      async plan({ handBack }) {
        const invalid = [{ ...install, [field]: value }];
        return handBack ? { blocked: 'Not allowed', steps: invalid } : invalid;
      },
      state: z.any(),
    });
    // eslint-disable-next-line no-await-in-loop
    await expect(run({}, { handBack: false, managed: {} })).rejects.toThrow();
    // eslint-disable-next-line no-await-in-loop
    await expect(run({}, { handBack: true, managed: {} })).rejects.toThrow();
  }
});

test('only a step with an action can carry the mark for root', () => {
  const marked = { ...install, privileged: true } as const;
  expect(stepList.safeParse([marked]).success).toBe(true);
  expect(stepList.safeParse([{ ...marked, action: null }]).success).toBe(false);
  expect(stepList.safeParse([{ ...install, privileged: false }]).success).toBe(false);
});

test('a key that no record keeps fails the plan, and one that every object has does not', () => {
  expect(stepList.safeParse([{ ...install, key: '__proto__' }]).success).toBe(false);
  expect(stepList.safeParse([{ ...install, key: 'constructor' }]).success).toBe(true);
});

test('a recipe with confirm asks for exact review and plans with what it confirms', async () => {
  const seen: unknown[] = [];
  let answer: { after: string; key: string; state: string | null }[] = [];
  const run = defineChanges({
    async apply() {
      return { outcome: 'failed', reason: 'Not used.' };
    },
    async confirm(lost, context) {
      seen.push([lost.map((s) => s.key), context.managed]);
      return answer;
    },
    input: z.number(),
    async plan({ managed }) {
      seen.push(managed);
      return Object.hasOwn(managed, 'stop') ? { blocked: 'Stopped.' } : [keep];
    },
    state: z.string(),
  });
  expect(await run(groups, request)).toEqual({ exact: true, kind: 'planned', steps: [keep] });
  answer = [
    { after: '1', key: 'new', state: 'mine' },
    { after: 'gone', key: 'old', state: null },
  ];
  const lost = [install, remove];
  seen.length = 0;
  expect(await run(groups, { ...request, lost })).toEqual({
    confirmed: answer,
    exact: true,
    kind: 'planned',
    steps: [keep],
  });
  expect(seen).toEqual([[['new', 'old'], { old: 'existing' }], { new: 'mine' }]);
  const stop = { ...install, key: 'stop' };
  answer = [{ after: '1', key: 'stop', state: 'x' }];
  expect(await run(groups, { ...request, lost: [stop] })).toEqual({
    confirmed: answer,
    exact: true,
    kind: 'blocked',
    reason: 'Stopped.',
  });
  // A key that was not asked for, one that is repeated and a state that the schema rejects.
  await expect(run(groups, { ...request, lost })).rejects.toThrow();
  answer = [answer[0]!, answer[0]!];
  await expect(run(groups, { ...request, lost: [stop] })).rejects.toThrow();
  answer = JSON.parse('[{"after":"1","key":"stop","state":5}]');
  await expect(run(groups, { ...request, lost: [stop] })).rejects.toThrow();
});

test('a recipe without confirm confirms nothing and reports no exact review', async () => {
  const { run } = fixture();
  expect(await run(groups, { ...request, lost: [install] })).toEqual({ kind: 'planned', steps });
});

type Together = Parameters<typeof defineChanges<z.ZodNumber, z.ZodString>>[0]['applyAll'];
const actions = steps.filter((step) => step.action !== null);
const together = async (applyAll: NonNullable<Together>, time?: { startWithin: number }) =>
  defineChanges({ applyAll, input: z.number(), plan: async () => steps, state: z.string() })(
    groups,
    { ...request, reviewed: steps },
    time,
  );
const done = (key: string) => ({ after: 'x', key, outcome: 'verified' as const, state: 's' });

test('one transaction gets every action once, and a step after a failed one keeps its result', async () => {
  const calls: unknown[] = [];
  const failed = { key: 'old', outcome: 'failed' as const, reason: 'Its script failed.' };
  const reply = await together(
    async (given, context, time) => {
      calls.push([given, context.managed, time]);
      return { kind: 'applied', results: [done('later'), failed, done('new')] };
    },
    { startWithin: 5000 },
  );
  expect(calls).toEqual([[actions, request.managed, { startWithin: expect.any(Number) }]]);
  // In reviewed order, whatever the order of the answer.
  expect(reply).toEqual({ kind: 'applied', results: [done('new'), failed, done('later')] });
});
test('a refused transaction keeps its reason and claims no result', async () => {
  for (const kind of ['stale', 'blocked'] as const) {
    // eslint-disable-next-line no-await-in-loop
    expect(await together(async () => ({ kind, reason: 'It would also drop base.' }))).toEqual({
      kind,
      reason: 'It would also drop base.',
    });
  }
});
test.each([
  ['a thrown error', () => Promise.reject(new Error('private diagnostic'))],
  ['a missing key', async () => ({ kind: 'applied', results: [done('new'), done('old')] })],
  [
    'a repeated key',
    async () => ({ kind: 'applied', results: [done('new'), done('new'), done('old')] }),
  ],
  [
    'an unknown key',
    async () => ({ kind: 'applied', results: [done('new'), done('old'), done('other')] }),
  ],
  [
    'an invalid state',
    async () => ({
      kind: 'applied',
      results: [done('new'), done('old'), { ...done('later'), state: 1 }],
    }),
  ],
  ['an unknown kind', async () => ({ kind: 'done' })],
])('%s makes every step of a transaction uncertain', async (_, answer) => {
  // eslint-disable-next-line typescript/no-explicit-any, typescript/no-unsafe-type-assertion -- A recipe can return anything.
  const reply = await together(answer as any);
  expect(reply).toMatchObject({
    kind: 'applied',
    results: actions.map(({ key }) => ({ key, outcome: 'uncertain' })),
  });
  expect(JSON.stringify(reply)).not.toContain('private diagnostic');
});
test('single steps stop when the time to start another one is over', async () => {
  const { calls, run } = fixture();
  expect(await run(groups, { ...request, reviewed: steps }, { startWithin: 0 })).toEqual({
    kind: 'applied',
    results: [{ key: 'new', outcome: 'failed', reason: expect.stringMatching(/time/u) }],
  });
  expect(calls).toEqual([]);
});
test('a transaction can name what else differs afterwards, beside its results', async () => {
  const results = [done('new'), done('old'), done('later')];
  const reason = 'Outside the review: base (half-configured).';
  expect(await together(async () => ({ kind: 'applied', reason, results }))).toEqual({
    kind: 'applied',
    reason,
    results,
  });
});
