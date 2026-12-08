import { expect, test } from 'vite-plus/test';

import { newLogIdentity } from './identity.js';
import {
  applyRequestSchema,
  planAnswerSchema,
  planDigestSchema,
  stateAnswerSchema,
} from './requests.js';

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
