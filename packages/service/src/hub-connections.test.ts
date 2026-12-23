import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:tls';

import type { Exchange } from '@handspike/api/connection.js';
import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { maxRunBytes } from '@handspike/api/run.js';
import { parseParty, versionHeader } from '@handspike/api/version.js';
import { textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { connectAgent, openAgentSocket } from './agent-connection.js';
import type { AgentHandlers } from './agent-connection.js';
import { hubConnections } from './hub-connections.js';
import type { ConnectionData, ConnectionRecord } from './hub-connections.js';
import { issueServingCertificate, makeTrustAnchor } from './hub-identity.js';
import { verifiedHub } from './verified-hub.js';

// The Hub's side of the Agent connection, on a real TLS listener under a trust anchor, against the
// real Agent side or a scripted client that plays an Agent frame by frame.

const nodeA = nodeIdentitySchema.parse('node-a');
const hostname = '127.0.0.1';
const hubVersion = '0.6.0';

type Options = {
  /** The Hub credential the Hub holds for the Node; `null` for none. */
  readonly hubHolds?: string | null;
  readonly accepts?: (data: ConnectionData) => boolean;
  readonly checkEvery?: number;
};

// A Hub serving the Agent connection over TLS, with the credentials of one pairing.
async function hub(options: Options = {}) {
  const anchor = await makeTrustAnchor(runOpenssl);
  const serving = await issueServingCertificate({
    anchor,
    names: [hostname],
    run: runOpenssl,
    workFolder: makeScratchDirectory('hub-connections'),
  });
  const agentCredential = newCredential('agent');
  const hubCredential = newCredential('hub');
  let held = options.hubHolds === undefined ? hubCredential : options.hubHolds;
  const events: string[] = [];
  const opened: string[] = [];
  const record: ConnectionRecord = {
    closed: () => events.push('closed'),
    opened: (_connection, node) => events.push(`opened ${node}`),
    ready: () => events.push('ready'),
    refused: () => events.push('refused'),
  };
  const links = hubConnections({
    ...(options.accepts === undefined ? {} : { accepts: options.accepts }),
    ...(options.checkEvery === undefined ? {} : { checkEvery: options.checkEvery }),
    hubCredential: () => held ?? undefined,
    onOpenForCalls: (node) => opened.push(node),
    record,
    version: hubVersion,
  });
  // The Hub's side of the newest connection, to read what the runtime still holds to send.
  let newest: Bun.ServerWebSocket<ConnectionData> | undefined;
  const server = Bun.serve<ConnectionData>({
    fetch(request, listener) {
      const data = {
        credentialHash: credentialHash(agentCredential),
        node: nodeA,
        version: parseParty(request.headers.get(versionHeader) ?? '')?.version ?? '',
      };
      return listener.upgrade(request, { data }) ? undefined : new Response(null, { status: 400 });
    },
    hostname,
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
    websocket: {
      ...links.websocket,
      open(socket) {
        newest = socket;
        void links.websocket.open?.(socket);
      },
    },
  });
  onTestFinished(() => server.stop(true));
  const origin = `https://${hostname}:${server.port}`;
  const peer = verifiedHub(origin, anchor.certificate);
  // The real Agent side, which keeps `hubKnown` as its pairing's Hub credential.
  function agent(
    serve: AgentHandlers['serve'],
    { hubKnown = hubCredential, version = hubVersion } = {},
  ) {
    const agentOpened: number[] = [];
    const client = connectAgent(peer, agentCredential, version, {
      hubCredentialHash: credentialHash(hubKnown),
      onOpenForCalls: () => agentOpened.push(1),
      serve,
    });
    onTestFinished(client.stop);
    return { opened: agentOpened, stop: client.stop };
  }
  return {
    agent,
    agentCredential,
    anchor: anchor.certificate,
    buffered: () => newest?.getBufferedAmount() ?? 0,
    events,
    /** Changes the Hub credential the Hub holds for the Node, as a reset or a pairing does. */
    hold: (credential: string | null) => {
      held = credential;
    },
    hubCredential,
    links,
    opened,
    peer,
    port: server.port ?? 0,
  };
}

const echo: AgentHandlers['serve'] = async ({ body, name }) => ({
  body: { body, name },
  status: 200,
});

// A scripted Agent over the real WebSocket client: it records every frame, and answers the hello
// and the opening probe only when told to.
async function scripted(
  fixture: Awaited<ReturnType<typeof hub>>,
  { version = hubVersion, replies = true } = {},
) {
  const socket = openAgentSocket(fixture.peer, fixture.agentCredential, version);
  onTestFinished(() => socket.terminate());
  const frames: string[] = [];
  const arrived: ((frame: string) => void)[] = [];
  socket.addEventListener('message', ({ data }) => {
    const frame = String(data);
    frames.push(frame);
    for (const wake of arrived.splice(0)) {
      wake(frame);
    }
    if (replies && frame.startsWith('probe ')) {
      socket.send(`reply ${frame.slice(6)}`);
    }
  });
  const opened = Promise.withResolvers<void>();
  socket.addEventListener('open', () => opened.resolve());
  await opened.promise;
  // The next frame of `kind` to arrive, or one that already did.
  async function next(kind: string): Promise<string> {
    for (;;) {
      const found = frames.find((frame) => frame.startsWith(`${kind} `));
      if (found !== undefined) {
        frames.splice(frames.indexOf(found), 1);
        return found;
      }
      const { promise, resolve } = Promise.withResolvers<string>();
      arrived.push(resolve);
      // oxlint-disable-next-line eslint/no-await-in-loop -- frames arrive one at a time.
      await promise;
    }
  }
  return { frames, next, socket };
}

// The id of a call frame.
function callIdOf(frame: string): string {
  const value: unknown = JSON.parse(frame.slice(5));
  if (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'string'
  ) {
    return value.id;
  }
  throw new Error('No call id');
}

test('the hello and the answered probe open a connection for calls, and a call round-trips', async () => {
  const fixture = await hub();
  const agent = fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  await expect.poll(() => agent.opened).toEqual([1]);
  expect(fixture.opened).toEqual([nodeA]);
  expect(fixture.events).toEqual(['opened node-a', 'ready']);
  expect(fixture.links.agentVersion(nodeA)).toBe(hubVersion);
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 5000 })).toEqual({
    body: { name: 'status' },
    kind: 'answer',
    status: 200,
  });
  expect(await fixture.links.call(nodeA, 'withdraw', { run: 'r' }, { timeoutMs: 5000 })).toEqual({
    body: { body: { run: 'r' }, name: 'withdraw' },
    kind: 'answer',
    status: 200,
  });
  expect(agent.opened).toEqual([1]);
  expect(fixture.opened).toEqual([nodeA]);
});

test('a run call of 4 MiB round-trips', async () => {
  const fixture = await hub();
  fixture.agent(async ({ body }) => ({
    body: { bytes: JSON.stringify(body).length },
    status: 202,
  }));
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  const body = { padding: 'x'.repeat(maxRunBytes - 20) };
  expect(await fixture.links.call(nodeA, 'run', body, { timeoutMs: 10000 })).toEqual({
    body: { bytes: JSON.stringify(body).length },
    kind: 'answer',
    status: 202,
  });
});

test('without a Hub credential the Hub sends no hello, and the connection never opens for calls', async () => {
  const fixture = await hub({ hubHolds: null });
  const probe = await scripted(fixture, { replies: false });
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(true);
  expect(await fixture.links.whenOpenForCalls(nodeA, 100)).toBe(false);
  expect(probe.frames).toEqual([]);
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toMatchObject({
    kind: 'not-reached',
  });
  probe.socket.terminate();

  // The real Agent answers nothing before a hello: a probe is not answered.
  const real = fixture.agent(echo);
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(true);
  await expect(fixture.links.probe(nodeA)).rejects.toThrow('Agent to pair again');
  // The Hub sent nothing, so the Agent did not take a probe for a wrong hello and close.
  await Bun.sleep(50);
  expect(fixture.links.connected(nodeA)).toBe(true);
  expect(fixture.links.refusedHello(nodeA)).toBe(false);
  expect(fixture.links.openForCalls(nodeA)).toBe(false);
  expect(real.opened).toEqual([]);
  expect(fixture.opened).toEqual([]);
});

test('an Agent that refuses the Hub credential closes with 1008, and the Hub remembers', async () => {
  const fixture = await hub();
  expect(fixture.links.refusedHello(nodeA)).toBe(false);
  const wrong = fixture.agent(echo, { hubKnown: newCredential('hub') });
  await expect.poll(() => fixture.links.refusedHello(nodeA)).toBe(true);
  expect(fixture.events.slice(0, 3)).toEqual(['opened node-a', 'refused', 'closed']);
  expect(fixture.links.openForCalls(nodeA)).toBe(false);
  wrong.stop();
  fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  expect(fixture.links.refusedHello(nodeA)).toBe(false);
});

test('a refusal of the Hub credential is forgotten once the Hub holds another', async () => {
  const fixture = await hub();
  const wrong = fixture.agent(echo, { hubKnown: newCredential('hub') });
  await expect.poll(() => fixture.links.refusedHello(nodeA)).toBe(true);
  wrong.stop();
  fixture.hold(newCredential('hub'));
  expect(fixture.links.refusedHello(nodeA)).toBe(false);
  fixture.hold(null);
  expect(fixture.links.refusedHello(nodeA)).toBe(false);
});

test('a call to a Node with no connection is not reached', async () => {
  const fixture = await hub();
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toEqual({
    kind: 'not-reached',
    reason: 'The Node has no Agent connection.',
  });
  expect(await fixture.links.whenOpenForCalls(nodeA, 20)).toBe(false);
  const aborted = new AbortController();
  const waiting = fixture.links.whenOpenForCalls(nodeA, 5000, aborted.signal);
  aborted.abort();
  expect(await waiting).toBe(false);
});

test('a call after a revocation is not reached, and closes the connection', async () => {
  let accepted = true;
  const fixture = await hub({ accepts: () => accepted });
  fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  accepted = false;
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toMatchObject({
    kind: 'not-reached',
  });
  expect(fixture.links.connected(nodeA)).toBe(false);
});

test('a call for one pairing is not reached on a connection of another', async () => {
  const served: string[] = [];
  const fixture = await hub();
  fixture.agent(async (call) => {
    served.push(call.name);
    return echo(call);
  });
  await expect.poll(() => fixture.links.openForCalls(nodeA)).toBe(true);
  const call = async (credential: string) =>
    fixture.links.call(nodeA, 'run', {}, { pairing: credentialHash(credential), timeoutMs: 1000 });
  expect(await call(newCredential('agent'))).toEqual({
    kind: 'not-reached',
    reason: 'The Node was paired again before the call.',
  });
  expect(served).toEqual([]);
  expect(await call(fixture.agentCredential)).toMatchObject({ kind: 'answer' });
});

test('a connection whose pairing ended as it opened gets no hello, and ends no other', async () => {
  let accepts = true;
  const fixture = await hub({ accepts: () => accepts });
  fixture.agent(echo);
  await expect.poll(() => fixture.links.openForCalls(nodeA)).toBe(true);
  accepts = false;
  const socket = openAgentSocket(fixture.peer, fixture.agentCredential, hubVersion);
  const frames: unknown[] = [];
  const closed = Promise.withResolvers<number>();
  socket.addEventListener('message', ({ data }) => frames.push(data));
  socket.addEventListener('close', ({ code }) => closed.resolve(code));
  expect(await closed.promise).toBe(1008);
  expect(frames).toEqual([]);
  expect(fixture.events).toEqual(['opened node-a', 'ready']);
});

test('the check closes a connection whose credential the Hub no longer accepts', async () => {
  let accepted = true;
  const fixture = await hub({ accepts: () => accepted, checkEvery: 20 });
  fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  accepted = false;
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(false);
  expect(fixture.events).toEqual(['opened node-a', 'ready', 'closed']);
});

test('a call after the Hub lost the Hub credential of its hello is not reached, and closes the connection', async () => {
  const fixture = await hub();
  fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  fixture.hold(null);
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toMatchObject({
    kind: 'not-reached',
  });
  expect(fixture.links.connected(nodeA)).toBe(false);

  fixture.hold(fixture.hubCredential);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  fixture.hold(newCredential('hub'));
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toMatchObject({
    kind: 'not-reached',
  });
});

test('the check closes a connection after the Hub lost the Hub credential of its hello', async () => {
  const fixture = await hub({ checkEvery: 20 });
  fixture.agent(echo);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  fixture.hold(null);
  await expect.poll(() => fixture.links.openForCalls(nodeA)).toBe(false);
  expect(fixture.events.slice(0, 3)).toEqual(['opened node-a', 'ready', 'closed']);
});

test('an Agent at another version is sent only the update call', async () => {
  const fixture = await hub();
  fixture.agent(echo, { version: '0.5.0' });
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  expect(fixture.links.agentVersion(nodeA)).toBe('0.5.0');
  const status = await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 });
  expect(status.kind).toBe('not-reached');
  expect(status.kind !== 'answer' && status.reason).toMatch(/0\.5\.0.*0\.6\.0/u);
  expect(await fixture.links.call(nodeA, 'update', { a: 1 }, { timeoutMs: 5000 })).toMatchObject({
    kind: 'answer',
    status: 200,
  });
});

test('a call with no answer in time ends with no answer, and closes the connection only when told', async () => {
  const fixture = await hub();
  const aborted: string[] = [];
  fixture.agent(async ({ name, signal }) => {
    const { promise, resolve } = Promise.withResolvers<{ status: number }>();
    signal.addEventListener('abort', () => {
      aborted.push(name);
      resolve({ status: 500 });
    });
    return promise;
  });
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 50 })).toEqual({
    kind: 'no-answer',
    reason: 'The Agent did not answer within 50 ms.',
  });
  expect(fixture.links.connected(nodeA)).toBe(true);
  const other = fixture.links.call(nodeA, 'inventory', undefined, { timeoutMs: 5000 });
  const given = await fixture.links.call(
    nodeA,
    'run',
    {},
    { closeOnNoAnswer: true, timeoutMs: 50 },
  );
  expect(given.kind).toBe('no-answer');
  expect(await other).toMatchObject({ kind: 'no-answer' });
  expect(fixture.links.connected(nodeA)).toBe(false);
  await expect.poll(() => aborted.toSorted()).toEqual(['inventory', 'run', 'status']);
});

test('a connection that closes while a call waits ends the call with no answer', async () => {
  const fixture = await hub();
  const agent = fixture.agent(async () => Promise.withResolvers<never>().promise);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  const waiting = fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 5000 });
  await Bun.sleep(20);
  agent.stop();
  expect(await waiting).toEqual({
    kind: 'no-answer',
    reason: 'The Agent connection closed before the answer came.',
  });
});

test('calls outstanding together take their own answers, in any order, and others are ignored', async () => {
  const fixture = await hub();
  const agent = await scripted(fixture);
  await agent.next('hello');
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  const first = fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 5000 });
  const second = fixture.links.call(nodeA, 'inventory', undefined, { timeoutMs: 5000 });
  const firstId = callIdOf(await agent.next('call'));
  const secondId = callIdOf(await agent.next('call'));
  agent.socket.send(`answer ${JSON.stringify({ id: crypto.randomUUID(), status: 500 })}`);
  agent.socket.send(`answer ${JSON.stringify({ body: 'second', id: secondId, status: 503 })}`);
  expect(await second).toEqual({ body: 'second', kind: 'answer', status: 503 });
  agent.socket.send(`answer ${JSON.stringify({ id: firstId, status: 200 })}`);
  expect(await first).toEqual({ body: undefined, kind: 'answer', status: 200 });
});

test('an answer on another connection does not settle a call', async () => {
  const fixture = await hub();
  const old = await scripted(fixture);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  const waiting = fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 300 });
  const id = callIdOf(await old.next('call'));
  const current = await scripted(fixture, { replies: false });
  await expect.poll(() => old.socket.readyState).toBe(WebSocket.CLOSED);
  current.socket.send(`answer ${JSON.stringify({ id, status: 200 })}`);
  expect(await waiting).toMatchObject({ kind: 'no-answer' });
});

test('a call sent while the opening probe is outstanding waits for it, then is sent', async () => {
  const fixture = await hub();
  const agent = await scripted(fixture, { replies: false });
  await agent.next('hello');
  const probe = await agent.next('probe');
  const waiting = fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 5000 });
  await Bun.sleep(50);
  expect(agent.frames).toEqual([]);
  agent.socket.send(`reply ${probe.slice(6)}`);
  const id = callIdOf(await agent.next('call'));
  agent.socket.send(`answer ${JSON.stringify({ id, status: 200 })}`);
  expect(await waiting).toMatchObject({ kind: 'answer', status: 200 });
});

test("a call that waited on a replaced connection's opening probe waits for the new one's", async () => {
  const fixture = await hub();
  const first = await scripted(fixture, { replies: false });
  await first.next('probe');
  const waiting = fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 5000 });
  await Bun.sleep(50);
  const second = await scripted(fixture, { replies: false });
  const probe = await second.next('probe');
  await Bun.sleep(50);
  const answering = (async () => {
    const id = callIdOf(await second.next('call'));
    second.socket.send(`answer ${JSON.stringify({ id, status: 200 })}`);
  })();
  second.socket.send(`reply ${probe.slice(6)}`);
  expect(await waiting).toMatchObject({ kind: 'answer', status: 200 });
  await answering;
}, 10000);

test('a call whose opening probe goes unanswered is not reached, and the Hub closes the connection', async () => {
  const fixture = await hub();
  const agent = await scripted(fixture, { replies: false });
  await agent.next('probe');
  const started = performance.now();
  expect(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 1000 })).toMatchObject({
    kind: 'not-reached',
  });
  expect(performance.now() - started).toBeGreaterThan(4000);
  expect(fixture.links.connected(nodeA)).toBe(false);
  await expect.poll(() => agent.socket.readyState).toBe(WebSocket.CLOSED);
  expect(fixture.events).toEqual(['opened node-a', 'closed']);
}, 10000);

test('no reason and no refusal names a credential', async () => {
  let accepted = true;
  const fixture = await hub({ accepts: () => accepted });
  const texts: string[] = [];
  const reasonOf = (exchange: Exchange) => {
    texts.push(JSON.stringify(exchange));
  };
  const refusing = fixture.agent(echo, { hubKnown: newCredential('hub') });
  await expect.poll(() => fixture.links.refusedHello(nodeA)).toBe(true);
  refusing.stop();
  reasonOf(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 100 }));
  fixture.agent(echo, { version: '0.5.0' });
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  reasonOf(await fixture.links.call(nodeA, 'status', undefined, { timeoutMs: 100 }));
  accepted = false;
  reasonOf(await fixture.links.call(nodeA, 'update', undefined, { timeoutMs: 100 }));
  await fixture.links.probe(nodeA).catch((error: unknown) => texts.push(String(error)));
  texts.push(...fixture.events);
  expect(texts.length).toBeGreaterThan(4);
  expect(textsHolding(texts, fixture.hubCredential)).toEqual([]);
  expect(textsHolding(texts, fixture.agentCredential)).toEqual([]);
});

// A WebSocket client over a bare TLS socket, which answers no ping unless told to, and whose
// reading can be paused: an Agent that is silent, or that reads a large frame slowly.
async function bareAgent(fixture: Awaited<ReturnType<typeof hub>>) {
  const socket = connect({ ca: fixture.anchor, host: hostname, port: fixture.port });
  onTestFinished(() => {
    socket.destroy();
  });
  await once(socket, 'secureConnect');
  socket.write(
    [
      'GET /api/v1/connection HTTP/1.1',
      `Host: ${hostname}:${fixture.port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
      'Sec-WebSocket-Version: 13',
      `${versionHeader}: agent/${hubVersion}`,
      '',
      '',
    ].join('\r\n'),
  );
  const texts: string[] = [];
  let pings = 0;
  let upgraded = false;
  const chunks: Buffer[] = [];
  let held = 0;
  // The bytes held before another frame can be whole, so reading 4 MiB stays linear.
  let need = 0;
  // Sends one masked frame, as a client must.
  function send(opcode: number, payload: Buffer) {
    const mask = randomBytes(4);
    const length =
      payload.length < 126
        ? Buffer.from([0x80 | payload.length])
        : Buffer.from([0x80 | 126, payload.length >> 8, payload.length % 256]);
    const masked = Buffer.from(payload.map((byte, index) => byte ^ (mask[index % 4] ?? 0)));
    socket.write(Buffer.concat([Buffer.from([0x80 | opcode]), length, mask, masked]));
  }
  // Reads every whole frame held.
  function parse() {
    let buffer = Buffer.concat(chunks);
    chunks.length = 0;
    if (!upgraded) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        chunks.push(buffer);
        return;
      }
      upgraded = true;
      buffer = buffer.subarray(end + 4);
    }
    need = 0;
    for (;;) {
      if (buffer.length < 2) {
        need = 2;
        break;
      }
      const opcode = (buffer[0] ?? 0) & 15;
      let length = (buffer[1] ?? 0) & 127;
      let offset = 2;
      if (length === 126) {
        length = buffer.length < 4 ? Infinity : buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        length = buffer.length < 10 ? Infinity : Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) {
        need = Number.isFinite(length) ? offset + length : buffer.length + 1;
        break;
      }
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      if (opcode === 1) {
        const text = payload.toString();
        texts.push(text.length > 64 ? `${text.slice(0, 64)}…` : text);
        if (text.startsWith('probe ')) {
          send(1, Buffer.from(`reply ${text.slice(6)}`));
        }
      } else if (opcode === 9) {
        pings += 1;
        if (state.pongs) {
          send(10, Buffer.from(payload));
        }
      }
    }
    chunks.push(buffer);
    held = buffer.length;
  }
  // Whether it answers pings, and how long it waits after each chunk it reads.
  const state: { pongs: boolean; throttleMs: () => number } = { pongs: false, throttleMs: () => 0 };
  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    held += chunk.length;
    if (held >= need) {
      parse();
    }
    const throttle = state.throttleMs();
    if (throttle > 0) {
      socket.pause();
      setTimeout(() => socket.resume(), throttle);
    }
  });
  return {
    pings: () => pings,
    send: (text: string) => send(1, Buffer.from(text)),
    socket,
    state,
    texts,
  };
}

test('a check drops a connection whose Agent fell silent after one unanswered ping', async () => {
  const fixture = await hub({ checkEvery: 50 });
  const agent = await bareAgent(fixture);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(false);
  expect(agent.pings()).toBe(1);
});

test('a check keeps a connection whose Agent sends frames, though it answers no ping', async () => {
  const fixture = await hub({ checkEvery: 50 });
  const agent = await bareAgent(fixture);
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  const chatter = setInterval(() => agent.send('noise'), 10);
  onTestFinished(() => clearInterval(chatter));
  await expect.poll(() => agent.pings(), { timeout: 5000 }).toBeGreaterThan(4);
  expect(fixture.links.connected(nodeA)).toBe(true);
  clearInterval(chatter);
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(false);
});

test('a check keeps a connection busy with a large frame its Agent reads slowly', async () => {
  const fixture = await hub({ checkEvery: 100 });
  const agent = await bareAgent(fixture);
  agent.state.pongs = true;
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  agent.socket.pause();
  // Three run calls, more than the kernel's socket buffers take, so the runtime holds the rest.
  const body = { padding: 'x'.repeat(maxRunBytes - 20) };
  const sent = [1, 2, 3].map(() => fixture.links.call(nodeA, 'run', body, { timeoutMs: 10000 }));
  await Bun.sleep(30);
  expect(fixture.buffered()).toBeGreaterThan(maxRunBytes);
  const started = performance.now();
  // Read one chunk at a time while the Hub's runtime still holds part of the frame, so the frame
  // takes many checks to leave it.
  agent.state.throttleMs = () => (fixture.buffered() > 0 ? 20 : 0);
  agent.socket.resume();
  await expect
    .poll(() => agent.texts.filter((text) => text.startsWith('call ')).length, { timeout: 8000 })
    .toBe(3);
  expect(performance.now() - started).toBeGreaterThan(300);
  expect(fixture.links.connected(nodeA)).toBe(true);
  await expect.poll(() => agent.pings()).toBeGreaterThan(1);
  await Bun.sleep(200);
  expect(fixture.links.connected(nodeA)).toBe(true);
  void Promise.all(sent);
}, 15000);

test('a check drops a connection whose Agent stopped reading large frames', async () => {
  const fixture = await hub({ checkEvery: 50 });
  const agent = await bareAgent(fixture);
  agent.state.pongs = true;
  expect(await fixture.links.whenOpenForCalls(nodeA, 5000)).toBe(true);
  agent.socket.pause();
  const body = { padding: 'x'.repeat(maxRunBytes - 20) };
  const sent = [1, 2, 3].map(() => fixture.links.call(nodeA, 'run', body, { timeoutMs: 10000 }));
  await Bun.sleep(30);
  expect(fixture.buffered()).toBeGreaterThan(maxRunBytes);
  await expect.poll(() => fixture.links.connected(nodeA)).toBe(false);
  for (const exchange of await Promise.all(sent)) {
    expect(exchange).toMatchObject({ kind: 'no-answer' });
  }
});

test('a network check discards an authenticated connection and cannot use it or its replacement for a stale release', async () => {
  const { agent, links, opened } = await hub();
  agent(echo);
  expect(await links.whenOpenForCalls(nodeA, 3000)).toBe(true);
  const old = links.connectionFor(nodeA)!;
  const fresh = await links.reconnect(nodeA, 3000);
  expect(fresh).toBeDefined();
  expect(fresh).not.toBe(old);
  expect(opened).toHaveLength(2);
  expect((await links.call(nodeA, 'network', {}, { connection: old, timeoutMs: 500 })).kind).toBe(
    'not-reached',
  );
  expect(
    (await links.call(nodeA, 'network', {}, { connection: fresh!, timeoutMs: 500 })).kind,
  ).toBe('answer');
});
