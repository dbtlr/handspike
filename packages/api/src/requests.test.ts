import { expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { describeHoldReason } from './describe.js';
import { newLogIdentity } from './identity.js';
import {
  applyRequestSchema,
  holdReasonSchema,
  planAnswerSchema,
  planDigestSchema,
  splitHolds,
  stateAnswerSchema,
} from './requests.js';
import type { HoldReason } from './requests.js';

const digest = 'a'.repeat(64);

test('a digest is 64 lowercase hexadecimal digits', () => {
  expect(planDigestSchema.safeParse(digest).success).toBe(true);
  expect(planDigestSchema.safeParse('A'.repeat(64)).success).toBe(false);
  expect(planDigestSchema.safeParse('a'.repeat(63)).success).toBe(false);
});

test('an apply request names a digest or none, and refuses a field it does not know', () => {
  expect(applyRequestSchema.parse({})).toEqual({});
  expect(applyRequestSchema.parse({ digest })).toEqual({ digest });
  expect(applyRequestSchema.safeParse({ digest, node: 'node-b' }).success).toBe(false);
  expect(applyRequestSchema.safeParse({ digest: 'nope' }).success).toBe(false);
});

test('an answer is read ignoring the fields its reader does not know', () => {
  const answer = {
    behind: null,
    digest,
    later: true,
    node: 'node-a',
    outcome: 'planned',
    plan: {
      basis: { log: newLogIdentity(), sequence: 3 },
      cannotApply: [],
      changes: [],
      held: [],
      later: 1,
      node: 'node-a',
      plannedAt: '2026-12-07T12:00:00.000Z',
      run: [],
    },
  };
  const read = planAnswerSchema.parse(answer);
  expect(read).not.toHaveProperty('later');
  expect(read.outcome === 'planned' ? read.plan : undefined).not.toHaveProperty('later');
  expect(
    stateAnswerSchema.parse({
      behind: null,
      lastReport: null,
      node: 'node-a',
      providers: [],
      runs: [],
      summary: 'later',
    }),
  ).not.toHaveProperty('summary');
});

const held = (id: string, reason: HoldReason) => ({ id, reason });
const staged: HoldReason = {
  kind: 'requires-held',
  operation: 'stage clients of procedure update',
  rollout: { procedure: 'update', stage: 'clients' },
};

test('what waits for a stage is told from other holds, with everything held behind it', () => {
  const behind = held('c', { kind: 'requires-held', operation: 'b' });
  const direct = held('b', { kind: 'requires-held', operation: 'a' });
  const owed = held('d', { kind: 'attended' });
  const owedBehind = held('e', { kind: 'requires-held', operation: 'd' });
  const all = [behind, direct, held('a', staged), owed, owedBehind];
  expect(splitHolds(all)).toEqual({
    owed: [owed, owedBehind],
    staged: [behind, direct, held('a', staged)],
  });
});

test('a client from before stages reads the hold as one it knows', () => {
  const before = z.object({ kind: z.literal('requires-held'), operation: z.string() });
  const { operation } = before.parse(holdReasonSchema.parse(staged));
  expect(describeHoldReason({ kind: 'requires-held', operation })).toBe(
    'it requires stage clients of procedure update, which is held',
  );
});
