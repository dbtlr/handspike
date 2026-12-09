import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { operation } from '../../formula/formula.js';
import { agentExpectedAttempt } from './expected-attempt.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';

const attempt = '4f1c2a9e-6b7d-4e3f-8a5b-0c9d8e7f6a5b';
const agent = '/home/user/.local/bin/handspike-agent';
const state = '/home/user/.local/state/handspike-agent';

/** A machine whose Agent binary's `expect-attempt` writes the update record, as the Agent does. */
function fixture(refuse = false) {
  const root = makeScratchDirectory('expected-attempt');
  const folder = join(root, state);
  mkdirSync(folder, { recursive: true });
  const executor = rootedExecutor(root, {
    [agent]: (args) => {
      if (refuse) {
        return fails(1, 'The state folder is held by a running Agent.');
      }
      writeFileSync(
        join(folder, 'update.json'),
        JSON.stringify({ completed: [], expected: { attempt: args[1], version: '0.5.2' } }),
      );
      return ok();
    },
  });
  const op = operation(agentExpectedAttempt, { agent, attempt, state });
  return { executor, folder, run: () => runWith(executor, [op], join(root, 'backups')) };
}

test('agent.expected-attempt is a user formula named for the attempt', () => {
  expect(operation(agentExpectedAttempt, { agent, attempt, state }).id).toBe(
    `agent.expected-attempt:${attempt}`,
  );
  expect([agentExpectedAttempt.privilege, agentExpectedAttempt.version]).toEqual(['user', 1]);
});

test('an attempt not yet expected is recorded with the Agent binary’s expect-attempt', async () => {
  const { executor, folder, run } = fixture();
  writeFileSync(join(folder, 'update.json'), 'not json');
  expect((await run())[0]?.status).toBe('completed');
  expect(executor.calls).toEqual([[agent, 'expect-attempt', attempt, '--state', state]]);
});

test('an attempt already expected holds, and nothing runs', async () => {
  const { executor, folder, run } = fixture();
  writeFileSync(
    join(folder, 'update.json'),
    JSON.stringify({ completed: [], expected: { attempt, version: '0.5.2' } }),
  );
  expect((await run())[0]).toMatchObject({ detail: 'already holds', status: 'completed' });
  expect(executor.calls).toEqual([]);
});

test('an Agent that refuses fails the operation with its output', async () => {
  const { run } = fixture(true);
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toMatch(/held by a running Agent/u);
});
