import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { defineChanges } from './recipe.js';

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
  await expect(run({ tools: 'invalid' }, request)).rejects.toThrow();
  await expect(run(groups, { ...request, managed: { old: 1 } })).rejects.toThrow();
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
