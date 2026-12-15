import type { Exchange } from '@handspike/api/connection.js';
import {
  newInstanceIdentity,
  newLogIdentity,
  newRunIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { RunPush } from '@handspike/api/run.js';
import { expect, test } from 'vite-plus/test';

import { pushToAgent, statusOfAgent, withdrawFromAgent } from './agent-client.js';
import { scriptedCalls } from './scripted-calls.js';

// The Hub's side of the run call, the withdrawal and the status call, which travel over the Agent
// connection (ADR-0044, ADR-0054), against scripted connections.

const version = '0.4.0';
const nodeA = nodeIdentitySchema.parse('node-a');
const log = newLogIdentity();
const run = newRunIdentity();
const push: RunPush = {
  log,
  operations: [
    {
      attended: false,
      barrier: false,
      formula: 'brew.formula',
      formulaVersion: 1,
      id: 'brew:a',
      inputs: { name: 'a' },
      requires: [],
    },
  ],
  run,
};
const entry = { digest: 'a'.repeat(64), log, sequence: 4 };

// Connections whose every call comes back with `exchange`, and the Node's target on them.
function answering(exchange: Exchange, open = true) {
  const calls = scriptedCalls({ answer: () => exchange, open: () => open, version });
  return { calls, target: { calls, node: nodeA, timeoutMs: 2000 } };
}

const answer = (status: number, body: unknown): Exchange => ({ body, kind: 'answer', status });

test('a push is the run call of the run, waiting its bound and closing the connection on no answer', async () => {
  const { calls, target } = answering(answer(202, { entry, outcome: 'accepted', run }));
  expect(await pushToAgent(target, push)).toEqual({ entry, kind: 'accepted' });
  expect(calls.sent).toEqual([
    { body: push, closeOnNoAnswer: true, name: 'run', node: nodeA, timeoutMs: 2000 },
  ]);
});

test('each call waits 30 seconds when the target names no wait', async () => {
  const calls = scriptedCalls({ answer: () => answer(500, {}), version });
  const target = { calls, node: nodeA };
  await pushToAgent(target, push);
  await withdrawFromAgent(target, { log, run });
  await statusOfAgent(target);
  expect(calls.sent.map(({ name, timeoutMs }) => ({ name, timeoutMs }))).toEqual([
    { name: 'run', timeoutMs: 30_000 },
    { name: 'withdraw', timeoutMs: 30_000 },
    { name: 'status', timeoutMs: 30_000 },
  ]);
});

test.each([
  [409, { code: 'log_changed' }, 'log_changed'],
  [409, { code: 'withdrawn' }, 'withdrawn'],
  [503, { code: 'too_many_runs' }, 'too_many_runs'],
] as const)('a push answered %i %j is refused with its code', async (status, body, code) => {
  expect(await pushToAgent(answering(answer(status, body)).target, push)).toEqual({
    code,
    kind: 'refused',
  });
});

test.each([
  ['another status', 500, { entry, outcome: 'accepted', run }],
  ['an Agent that is ending', 503, { code: 'agent_ending' }],
  ['a refused version', 426, { code: 'version_unsupported' }],
  ['an acceptance of another run', 202, { entry, outcome: 'accepted', run: newRunIdentity() }],
  [
    'an acceptance under another log',
    202,
    { entry: { ...entry, log: newLogIdentity() }, outcome: 'accepted', run },
  ],
  ['a refusal at the wrong status', 503, { code: 'log_changed' }],
  ['a body that is no acceptance', 202, 'accepted'],
  ['no body', 202, undefined],
])('a push answered with %s got no answer', async (_what, status, body) => {
  expect(await pushToAgent(answering(answer(status, body)).target, push)).toMatchObject({
    kind: 'no-answer',
    status,
  });
});

test('a push to a Node with no connection open for calls never reached it', async () => {
  const { calls, target } = answering(answer(202, {}), false);
  expect(await pushToAgent(target, push)).toMatchObject({ kind: 'not-reached' });
  expect(calls.sent).toEqual([]);
});

test('a push the connection gave no answer to got no answer, with the reason it gave', async () => {
  const reason = 'The Agent did not answer within 2000 ms.';
  expect(await pushToAgent(answering({ kind: 'no-answer', reason }).target, push)).toEqual({
    kind: 'no-answer',
    reason,
  });
});

test('a withdrawal is the withdraw call of the run and the log, closing the connection on no answer', async () => {
  const { calls, target } = answering(answer(200, { entry, outcome: 'withdrawn', run }));
  expect(await withdrawFromAgent(target, { log, run })).toEqual({ entry, kind: 'withdrawn' });
  expect(calls.sent).toEqual([
    { body: { log, run }, closeOnNoAnswer: true, name: 'withdraw', node: nodeA, timeoutMs: 2000 },
  ]);
});

test('a withdrawal answered accepted names the acceptance; log_changed says so', async () => {
  expect(
    await withdrawFromAgent(answering(answer(200, { entry, outcome: 'accepted', run })).target, {
      log,
      run,
    }),
  ).toEqual({ entry, kind: 'accepted' });
  expect(
    await withdrawFromAgent(answering(answer(409, { code: 'log_changed' })).target, { log, run }),
  ).toEqual({ kind: 'log_changed' });
});

test.each([
  ['a withdrawal of another run', 200, { entry, outcome: 'withdrawn', run: newRunIdentity() }],
  ['a refusal the withdrawal never gives', 409, { code: 'withdrawn' }],
  ['another status', 500, { code: 'log_changed' }],
  ['an Agent that is ending', 503, { code: 'agent_ending' }],
])('a withdrawal answered with %s got no answer', async (_what, status, body) => {
  expect(
    await withdrawFromAgent(answering(answer(status, body)).target, { log, run }),
  ).toMatchObject({ kind: 'no-answer' });
});

test('a withdrawal to a Node with no connection open for calls never reached it', async () => {
  const { target } = answering(answer(200, {}), false);
  expect(await withdrawFromAgent(target, { log, run })).toMatchObject({ kind: 'not-reached' });
});

test('the status call has no body, does not close the connection, and reads the Agent status', async () => {
  const status = {
    instance: newInstanceIdentity(),
    node: nodeA,
    program: 'agent',
    sudo: true,
    version,
  } as const;
  const { calls, target } = answering(answer(200, status));
  expect(await statusOfAgent(target)).toEqual(status);
  expect(calls.sent).toEqual([
    { body: undefined, closeOnNoAnswer: false, name: 'status', node: nodeA, timeoutMs: 2000 },
  ]);
});

test.each([
  ['another status', answer(401, { code: 'unauthenticated' })],
  ['a body that is no status', answer(200, { node: 'node-a' })],
  ['no answer', { kind: 'no-answer', reason: 'closed' } as const],
  ['no connection', { kind: 'not-reached', reason: 'none' } as const],
])('a status call answered with %s gives no status', async (_what, exchange) => {
  expect(await statusOfAgent(answering(exchange).target)).toBeUndefined();
});
