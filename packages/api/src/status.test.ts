import { expect, test } from 'vite-plus/test';

import { agentStatusSchema, hubStatusSchema } from './status.js';

const instance = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';

test('the Agent status reads its fields and ignores one it does not know', () => {
  expect(
    agentStatusSchema.parse({
      instance,
      later: 1,
      node: 'node-a',
      program: 'agent',
      version: '0.5.2',
    }),
  ).toEqual({ instance, node: 'node-a', program: 'agent', version: '0.5.2' });
});

test('the Hub status reads the caller and ignores a field it does not know', () => {
  expect(
    hubStatusSchema.parse({
      caller: { kind: 'cli', later: 1, node: 'node-a' },
      later: 1,
      program: 'hub',
      version: '0.5.2',
    }),
  ).toEqual({ caller: { kind: 'cli', node: 'node-a' }, program: 'hub', version: '0.5.2' });
});

test('a status of the other program does not read', () => {
  expect(
    agentStatusSchema.safeParse({ instance, node: 'node-a', program: 'hub', version: '0.5.2' })
      .success,
  ).toBe(false);
  expect(
    hubStatusSchema.safeParse({
      caller: { kind: 'hub', node: 'node-a' },
      program: 'hub',
      version: '0.5.2',
    }).success,
  ).toBe(false);
});
