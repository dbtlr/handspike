import { newCredential } from '@handspike/api/credential.js';
import { newLogIdentity, newRunIdentity } from '@handspike/api/identity.js';
import { runsPath, withdrawPath } from '@handspike/api/paths.js';
import type { RunPush } from '@handspike/api/run.js';
import { versionHeader } from '@handspike/api/version.js';
import type { Server, TCPSocketListener } from 'bun';
import { afterEach, expect, test } from 'vite-plus/test';

import { pushToAgent, withdrawFromAgent } from './agent-client.js';
import type { AgentCallTarget } from './agent-client.js';

// The Hub's client of the Agent's run call and withdrawal, against a real server on the loopback
// standing in for the Agent.

const credential = newCredential('hub');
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

type Seen = { method: string; path: string; headers: Headers; body: unknown };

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

// A stand-in Agent answering every request with `answer`, recording what it was sent.
function agent(answer: (request: Request) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    fetch: async (request) => {
      const text = await request.text();
      seen.push({
        body: text === '' ? undefined : JSON.parse(text),
        headers: request.headers,
        method: request.method,
        path: new URL(request.url).pathname,
      });
      return answer(request);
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
    version: '0.4.0',
  };
  return { seen, target };
}

const answering = (status: number, body: unknown) =>
  agent(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }));

test('a push is a POST of the run to the Agent with the Hub credential and the version header', async () => {
  const { seen, target } = answering(202, { entry, outcome: 'accepted', run });
  expect(await pushToAgent(target, push)).toEqual({ entry, kind: 'accepted' });
  expect(seen).toHaveLength(1);
  const [call] = seen;
  expect(call?.method).toBe('POST');
  expect(call?.path).toBe(runsPath);
  expect(call?.headers.get('Authorization')).toBe(`Bearer ${credential}`);
  expect(call?.headers.get(versionHeader)).toBe('hub/0.4.0');
  expect(call?.headers.get('Content-Type')).toBe('application/json');
  expect(call?.body).toEqual(push);
});

test.each([
  [409, { code: 'log_changed' }, 'log_changed'],
  [409, { code: 'withdrawn' }, 'withdrawn'],
  [503, { code: 'too_many_runs' }, 'too_many_runs'],
] as const)('a push answered %i %j is refused with its code', async (status, body, code) => {
  expect(await pushToAgent(answering(status, body).target, push)).toEqual({
    code,
    kind: 'refused',
  });
});

test.each([
  ['another status', 500, { entry, outcome: 'accepted', run }],
  ['a refused credential', 401, { code: 'unauthenticated' }],
  ['an acceptance of another run', 202, { entry, outcome: 'accepted', run: newRunIdentity() }],
  [
    'an acceptance under another log',
    202,
    { entry: { ...entry, log: newLogIdentity() }, outcome: 'accepted', run },
  ],
  ['a refusal at the wrong status', 503, { code: 'log_changed' }],
  ['a body that is not JSON', 202, 'accepted'],
])('a push answered with %s got no answer', async (_what, status, body) => {
  expect(await pushToAgent(answering(status, body).target, push)).toMatchObject({
    kind: 'no-answer',
  });
});

test('a redirect is no answer, and is not followed', async () => {
  const elsewhere = answering(202, { entry, outcome: 'accepted', run });
  const { target } = agent(
    () =>
      new Response(null, {
        headers: { Location: `${elsewhere.target.agentOrigin}${runsPath}` },
        status: 307,
      }),
  );
  expect(await pushToAgent(target, push)).toMatchObject({ kind: 'no-answer' });
  expect(elsewhere.seen).toEqual([]);
});

test('an answer larger than the bound is no answer, and is not read whole', async () => {
  const { target } = agent(() =>
    Response.json({ code: 'too_many_runs', padding: 'x'.repeat(1024 * 1024) }, { status: 503 }),
  );
  const outcome = await pushToAgent(target, push);
  // Refused for its size, not for a timeout or a body that is not JSON.
  expect(outcome).toMatchObject({ kind: 'no-answer' });
  expect(outcome).toHaveProperty('reason', expect.stringContaining('larger than 65536 bytes'));
});

test('a push to an Agent that takes no connection never reached it', async () => {
  const { target } = answering(202, {});
  await servers[0]?.stop(true);
  const outcome = await pushToAgent(target, push);
  expect(outcome).toMatchObject({ kind: 'not-reached' });
  expect(JSON.stringify(outcome)).not.toContain(credential);
});

test('a push the Agent does not answer in time got no answer', async () => {
  const { seen, target } = agent(async () => {
    await Bun.sleep(2000);
    return Response.json({ entry, outcome: 'accepted', run }, { status: 202 });
  });
  expect(await pushToAgent({ ...target, timeoutMs: 100 }, push)).toEqual({
    kind: 'no-answer',
    reason: 'the Agent did not answer within 0.1 s',
  });
  expect(seen).toHaveLength(1);
});

test('a push whose connection breaks after the request is sent got no answer', async () => {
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
  const { port } = listener;
  const target: AgentCallTarget = {
    agentOrigin: `http://127.0.0.1:${port}`,
    credential,
    fetch,
    timeoutMs: 1000,
    version: '0.4.0',
  };
  const outcome = await pushToAgent(target, push);
  expect(outcome).toMatchObject({ kind: 'no-answer' });
  // The request arrived and the connection broke; the call did not merely run out of time.
  expect(dropped).toBeGreaterThan(0);
  expect(outcome).not.toMatchObject({ reason: expect.stringContaining('did not answer within') });
});

test('a withdrawal is a POST of the run and the log to the withdrawal path', async () => {
  const { seen, target } = answering(200, { entry, outcome: 'withdrawn', run });
  expect(await withdrawFromAgent(target, { log, run })).toEqual({ entry, kind: 'withdrawn' });
  expect(seen[0]?.path).toBe(withdrawPath);
  expect(seen[0]?.body).toEqual({ log, run });
  expect(seen[0]?.headers.get('Authorization')).toBe(`Bearer ${credential}`);
  expect(seen[0]?.headers.get(versionHeader)).toBe('hub/0.4.0');
});

test('a withdrawal answered accepted names the acceptance; log_changed says so', async () => {
  expect(
    await withdrawFromAgent(answering(200, { entry, outcome: 'accepted', run }).target, {
      log,
      run,
    }),
  ).toEqual({ entry, kind: 'accepted' });
  expect(
    await withdrawFromAgent(answering(409, { code: 'log_changed' }).target, { log, run }),
  ).toEqual({ kind: 'log_changed' });
});

test.each([
  ['a withdrawal of another run', 200, { entry, outcome: 'withdrawn', run: newRunIdentity() }],
  ['a refusal the withdrawal never gives', 409, { code: 'withdrawn' }],
  ['another status', 500, { code: 'log_changed' }],
])('a withdrawal answered with %s got no answer', async (_what, status, body) => {
  expect(await withdrawFromAgent(answering(status, body).target, { log, run })).toMatchObject({
    kind: 'no-answer',
  });
});

test('a withdrawal to an Agent that takes no connection never reached it', async () => {
  const { target } = answering(200, {});
  await servers[0]?.stop(true);
  expect(await withdrawFromAgent(target, { log, run })).toMatchObject({ kind: 'not-reached' });
});
