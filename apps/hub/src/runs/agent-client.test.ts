import type { Exchange } from '@handspike/api/connection.js';
import { newCredential } from '@handspike/api/credential.js';
import {
  newInstanceIdentity,
  newLogIdentity,
  newRunIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import { updatePath } from '@handspike/api/paths.js';
import type { RunPush } from '@handspike/api/run.js';
import { versionHeader } from '@handspike/api/version.js';
import type { Server, TCPSocketListener } from 'bun';
import { afterEach, describe, expect, test } from 'vite-plus/test';

import { callAgent, pushToAgent, statusOfAgent, withdrawFromAgent } from './agent-client.js';
import type { AgentCallTarget } from './agent-client.js';
import { scriptedCalls } from './scripted-calls.js';

// The Hub's side of the run call, the withdrawal and the status call, which travel over the Agent
// connection (ADR-0044, ADR-0054), against scripted connections; and `callAgent`, which the update
// call still sends to the Agent's listener, against a real server on the loopback.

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

// `callAgent` carries the update call to the Agent's listener until that call moves to the Agent
// connection too.
describe('callAgent', () => {
  const credential = newCredential('hub');
  let servers: Server<undefined>[] = [];
  let listeners: TCPSocketListener[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.stop(true)));
    for (const listener of listeners) {
      listener.stop(true);
    }
    servers = [];
    listeners = [];
  });

  type Seen = { method: string; path: string; headers: Headers; body: string };

  // A stand-in Agent answering every request with `reply`, recording what it was sent.
  function agent(reply: (request: Request) => Response | Promise<Response>) {
    const seen: Seen[] = [];
    const server = Bun.serve({
      fetch: async (request) => {
        seen.push({
          body: await request.text(),
          headers: request.headers,
          method: request.method,
          path: new URL(request.url).pathname,
        });
        return reply(request);
      },
      hostname: '127.0.0.1',
      port: 0,
    });
    servers.push(server);
    const target: AgentCallTarget = {
      agentOrigin: `http://127.0.0.1:${server.port}`,
      credential,
      fetch,
      timeoutMs: 2000,
      version,
    };
    return { seen, target };
  }

  const replying = (status: number, body: unknown) =>
    agent(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

  const post = { body: '{}', contentType: 'application/json', method: 'POST' } as const;

  test('a call carries the Hub credential, the version header and the body, and reads the answer', async () => {
    const { seen, target } = replying(202, { outcome: 'accepted' });
    expect(await callAgent(target, updatePath, post)).toEqual({
      body: { outcome: 'accepted' },
      kind: 'answer',
      status: 202,
    });
    expect(seen).toHaveLength(1);
    const [call] = seen;
    expect(call?.method).toBe('POST');
    expect(call?.path).toBe(updatePath);
    expect(call?.headers.get('Authorization')).toBe(`Bearer ${credential}`);
    expect(call?.headers.get(versionHeader)).toBe(`hub/${version}`);
    expect(call?.headers.get('Content-Type')).toBe('application/json');
    expect(call?.body).toBe('{}');
  });

  test('an answer that is not JSON is no answer', async () => {
    expect(await callAgent(replying(202, 'accepted').target, updatePath, post)).toMatchObject({
      kind: 'no-answer',
      status: 202,
    });
  });

  test('a redirect is no answer, and is not followed', async () => {
    const elsewhere = replying(202, {});
    const { target } = agent(
      () =>
        new Response(null, {
          headers: { Location: `${elsewhere.target.agentOrigin}${updatePath}` },
          status: 307,
        }),
    );
    expect(await callAgent(target, updatePath, post)).toMatchObject({ kind: 'no-answer' });
    expect(elsewhere.seen).toEqual([]);
  });

  test('an answer larger than the bound is no answer, and is not read whole', async () => {
    const { target } = agent(() =>
      Response.json({ padding: 'x'.repeat(1024 * 1024) }, { status: 503 }),
    );
    const outcome = await callAgent(target, updatePath, post);
    // Refused for its size, not for a timeout or a body that is not JSON.
    expect(outcome).toMatchObject({ kind: 'no-answer' });
    expect(outcome).toHaveProperty('reason', expect.stringContaining('larger than 65536 bytes'));
  });

  test('a call to an Agent that takes no connection never reached it, and names no credential', async () => {
    const { target } = replying(202, {});
    await servers[0]?.stop(true);
    const outcome = await callAgent(target, updatePath, post);
    expect(outcome).toMatchObject({ kind: 'not-reached' });
    expect(JSON.stringify(outcome)).not.toContain(credential);
  });

  test('a call the Agent does not answer in time got no answer', async () => {
    const { seen, target } = agent(async () => {
      await Bun.sleep(2000);
      return Response.json({}, { status: 202 });
    });
    expect(await callAgent({ ...target, timeoutMs: 100 }, updatePath, post)).toEqual({
      kind: 'no-answer',
      reason: 'the Agent did not answer within 0.1 s',
    });
    expect(seen).toHaveLength(1);
  });

  test('a call whose connection breaks after the request is sent got no answer', async () => {
    // A listener that takes the connection and drops it as soon as the request arrives.
    let dropped = 0;
    const listener = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        data: (socket) => {
          dropped += 1;
          socket.terminate();
        },
      },
    });
    listeners.push(listener);
    const target: AgentCallTarget = {
      agentOrigin: `http://127.0.0.1:${listener.port}`,
      credential,
      fetch,
      timeoutMs: 1000,
      version,
    };
    const outcome = await callAgent(target, updatePath, post);
    expect(outcome).toMatchObject({ kind: 'no-answer' });
    // The request arrived and the connection broke; the call did not merely run out of time.
    expect(dropped).toBeGreaterThan(0);
    expect(outcome).not.toMatchObject({ reason: expect.stringContaining('did not answer within') });
  });
});
