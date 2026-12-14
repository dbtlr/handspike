import { agentFrameLimit } from '@handspike/api/connection.js';
import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, expect, onTestFinished, test, vi } from 'vite-plus/test';

import { connectAgent } from './agent-connection.js';
import type { AgentHandlers } from './agent-connection.js';
import { issueServingCertificate, makeTrustAnchor } from './hub-identity.js';
import { verifiedHub } from './verified-hub.js';

// The Agent's side of the Agent connection: its timings against a scripted socket on fake timers,
// and its frames against a scripted Hub on a real TLS listener under a trust anchor.

const hubCredential = newCredential('hub');
const handlers: AgentHandlers = {
  hubCredentialHash: credentialHash(hubCredential),
  serve: async () => ({ status: 404 }),
};

class Dial extends EventTarget {
  static attempts: Dial[] = [];
  constructor() {
    super();
    Dial.attempts.push(this);
  }
  terminate = vi.fn();
  close = vi.fn();
  send = vi.fn();
  receive(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Dial.attempts = [];
});

function start() {
  vi.stubGlobal('WebSocket', Dial);
  vi.useFakeTimers();
  return connectAgent(
    { fetch: vi.fn(), origin: 'https://hub.example.com', tls: {} },
    'unused',
    '0.0.0',
    handlers,
  );
}

test('connection attempts time out and retry at capped exponential intervals until stopped', () => {
  const agent = start();
  for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
    const attempt = Dial.attempts.at(-1);
    const count = Dial.attempts.length;
    vi.advanceTimersByTime(10000);
    expect(attempt?.terminate).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(seconds * 1000 - 1);
    expect(Dial.attempts).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(Dial.attempts).toHaveLength(count + 1);
  }
  Dial.attempts.at(-1)?.dispatchEvent(new Event('close'));
  agent.stop();
  expect(vi.getTimerCount()).toBe(0);
});

test('a heartbeat resets the retry delay and silence ends the link within 45 seconds', () => {
  const agent = start();
  Dial.attempts[0]?.dispatchEvent(new Event('close'));
  vi.advanceTimersByTime(1000);
  const online = Dial.attempts[1];
  online?.dispatchEvent(new Event('open'));
  vi.advanceTimersByTime(15000);
  online?.dispatchEvent(new Event('ping'));
  vi.advanceTimersByTime(44999);
  expect(online?.terminate).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1001);
  expect(online?.terminate).toHaveBeenCalledOnce();
  expect(Dial.attempts).toHaveLength(3);
  agent.stop();
  expect(vi.getTimerCount()).toBe(0);
});

test('any frame from the Hub counts as hearing from it', () => {
  const agent = start();
  const online = Dial.attempts[0];
  online?.dispatchEvent(new Event('open'));
  vi.advanceTimersByTime(40000);
  online?.receive('noise');
  vi.advanceTimersByTime(40000);
  expect(online?.terminate).not.toHaveBeenCalled();
  agent.stop();
});

test('a refused hello counts as a failed attempt, so the retry delay keeps doubling', () => {
  const agent = start();
  for (const seconds of [1, 2, 4]) {
    const attempt = Dial.attempts.at(-1);
    const count = Dial.attempts.length;
    attempt?.dispatchEvent(new Event('open'));
    attempt?.receive(`hello hub/0.0.0 ${newCredential('hub')}`);
    expect(attempt?.close).toHaveBeenCalledWith(1008, 'unauthenticated');
    attempt?.dispatchEvent(new Event('close'));
    vi.advanceTimersByTime(seconds * 1000 - 1);
    expect(Dial.attempts).toHaveLength(count);
    vi.advanceTimersByTime(1);
    expect(Dial.attempts).toHaveLength(count + 1);
  }
  // An accepted hello is a healthy exchange: the next retry waits one second again.
  const accepted = Dial.attempts.at(-1);
  accepted?.dispatchEvent(new Event('open'));
  accepted?.receive(`hello hub/0.0.0 ${hubCredential}`);
  expect(accepted?.close).not.toHaveBeenCalled();
  accepted?.dispatchEvent(new Event('close'));
  const count = Dial.attempts.length;
  vi.advanceTimersByTime(1000);
  expect(Dial.attempts).toHaveLength(count + 1);
  agent.stop();
});

// A Hub that plays the connection frame by frame over real TLS: each connection is handed to the
// test as it opens, with the frames the Agent sent on it and how it closed.
type Connection = {
  readonly socket: Bun.ServerWebSocket<number>;
  readonly frames: string[];
  readonly closed: PromiseWithResolvers<{ code: number; reason: string }>;
  /** The next frame of `kind` the Agent sends on this connection. */
  readonly next: (kind: string) => Promise<string>;
};

async function scriptedHub() {
  const anchor = await makeTrustAnchor(runOpenssl);
  const serving = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: makeScratchDirectory('agent-connection'),
  });
  const connections: Connection[] = [];
  const waiting: ((connection: Connection) => void)[] = [];
  const arrivals = new Map<number, (() => void)[]>();
  let count = 0;
  const server = Bun.serve<number>({
    fetch: (request, listener) =>
      listener.upgrade(request, { data: count++ })
        ? undefined
        : new Response(null, { status: 400 }),
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
    websocket: {
      close(socket, code, reason) {
        connections[socket.data]?.closed.resolve({ code, reason });
      },
      maxPayloadLength: 64 * 1024 * 1024,
      message(socket, message) {
        connections[socket.data]?.frames.push(String(message));
        for (const wake of arrivals.get(socket.data)?.splice(0) ?? []) {
          wake();
        }
      },
      open(socket) {
        const frames: string[] = [];
        const next = async (kind: string): Promise<string> => {
          for (;;) {
            const found = frames.findIndex((frame) => frame.startsWith(`${kind} `));
            if (found !== -1) {
              return frames.splice(found, 1)[0] ?? '';
            }
            const { promise, resolve } = Promise.withResolvers<void>();
            arrivals.set(socket.data, [...(arrivals.get(socket.data) ?? []), resolve]);
            // oxlint-disable-next-line eslint/no-await-in-loop -- frames arrive one at a time.
            await promise;
          }
        };
        const opened: Connection = {
          closed: Promise.withResolvers<{ code: number; reason: string }>(),
          frames,
          next,
          socket,
        };
        connections[socket.data] = opened;
        for (const wake of waiting.splice(0)) {
          wake(opened);
        }
      },
    },
  });
  onTestFinished(() => server.stop(true));
  const peer = verifiedHub(`https://127.0.0.1:${server.port}`, anchor.certificate);
  // The connection numbered `index`, once it opens.
  async function connection(index: number): Promise<Connection> {
    for (;;) {
      const found = connections[index];
      if (found !== undefined) {
        return found;
      }
      const { promise, resolve } = Promise.withResolvers<Connection>();
      waiting.push(resolve);
      // oxlint-disable-next-line eslint/no-await-in-loop -- connections open one at a time.
      await promise;
    }
  }
  function agent(serve: AgentHandlers['serve'] = handlers.serve) {
    const opened: number[] = [];
    const client = connectAgent(peer, newCredential('agent'), '0.6.0', {
      hubCredentialHash: handlers.hubCredentialHash,
      onOpenForCalls: () => opened.push(1),
      serve,
    });
    onTestFinished(client.stop);
    return { opened, stop: client.stop };
  }
  return { agent, connection };
}

const hello = `hello hub/0.6.0 ${hubCredential}`;
const probeId = () => crypto.randomUUID();

test('before the hello the Agent answers nothing, and a probe first closes the connection', async () => {
  const hub = await scriptedHub();
  hub.agent();
  const first = await hub.connection(0);
  first.socket.send(`probe ${probeId()}`);
  expect(await first.closed.promise).toEqual({ code: 1008, reason: 'unauthenticated' });
  expect(first.frames).toEqual([]);
});

test('a hello naming another program or another credential is refused', async () => {
  const hub = await scriptedHub();
  hub.agent();
  const first = await hub.connection(0);
  first.socket.send(`hello agent/0.6.0 ${hubCredential}`);
  expect(await first.closed.promise).toEqual({ code: 1008, reason: 'unauthenticated' });
  const second = await hub.connection(1);
  second.socket.send(`hello hub/0.6.0 ${newCredential('hub')}`);
  expect(await second.closed.promise).toEqual({ code: 1008, reason: 'unauthenticated' });
  expect([...first.frames, ...second.frames]).toEqual([]);
}, 10000);

test('after the hello the Agent answers each probe, opens for calls once, and refuses a second hello', async () => {
  const hub = await scriptedHub();
  const agent = hub.agent();
  const first = await hub.connection(0);
  first.socket.send('noise before the hello');
  first.socket.send(`hello ${'x'.repeat(agentFrameLimit)}`);
  first.socket.send(hello);
  const ids = [probeId(), probeId()];
  first.socket.send(`probe ${ids[0]}`);
  expect(await first.next('reply')).toBe(`reply ${ids[0]}`);
  first.socket.send(`probe ${ids[1]}`);
  expect(await first.next('reply')).toBe(`reply ${ids[1]}`);
  expect(agent.opened).toEqual([1]);
  first.socket.send(hello);
  expect(await first.closed.promise).toEqual({ code: 1008, reason: 'unauthenticated' });
});

test('the Agent serves calls concurrently and answers each with its id', async () => {
  const served: { name: string; hub: string; body: unknown }[] = [];
  const finish = new Map<string, (answer: { status: number; body?: unknown }) => void>();
  const hub = await scriptedHub();
  hub.agent(async ({ body, hub: party, name }) => {
    served.push({ body, hub: party, name });
    const { promise, resolve } = Promise.withResolvers<{ status: number; body?: unknown }>();
    finish.set(name, resolve);
    return promise;
  });
  const first = await hub.connection(0);
  first.socket.send(hello);
  first.socket.send(`probe ${probeId()}`);
  await first.next('reply');
  const [runId, statusId, nameless] = [probeId(), probeId(), probeId()];
  first.socket.send(`call ${JSON.stringify({ body: { a: 1 }, id: runId, name: 'run' })}`);
  first.socket.send(`call ${JSON.stringify({ id: statusId, name: 'status' })}`);
  first.socket.send(`call ${JSON.stringify({ name: 'status' })}`);
  first.socket.send(`call ${JSON.stringify({ id: 'not-a-uuid', name: 'status' })}`);
  first.socket.send(`call ${JSON.stringify({ id: nameless })}`);
  await expect.poll(() => served.length).toBe(3);
  expect(served).toEqual([
    { body: { a: 1 }, hub: 'hub/0.6.0', name: 'run' },
    { body: undefined, hub: 'hub/0.6.0', name: 'status' },
    { body: undefined, hub: 'hub/0.6.0', name: '' },
  ]);
  finish.get('status')?.({ body: { s: 1 }, status: 200 });
  expect(JSON.parse((await first.next('answer')).slice(7))).toEqual({
    body: { s: 1 },
    id: statusId,
    status: 200,
  });
  finish.get('')?.({ body: { code: 'not_found' }, status: 404 });
  expect(JSON.parse((await first.next('answer')).slice(7))).toEqual({
    body: { code: 'not_found' },
    id: nameless,
    status: 404,
  });
  finish.get('run')?.({ status: 202 });
  expect(JSON.parse((await first.next('answer')).slice(7))).toEqual({ id: runId, status: 202 });
  await Bun.sleep(50);
  expect(first.frames).toEqual([]);
  expect(textsHolding([JSON.stringify(served)], hubCredential)).toEqual([]);
});

test('a call ends when its connection closes, and its answer never reaches the next connection', async () => {
  const signals: AbortSignal[] = [];
  const finish: ((answer: { status: number }) => void)[] = [];
  const hub = await scriptedHub();
  const agent = hub.agent(async ({ signal }) => {
    signals.push(signal);
    const { promise, resolve } = Promise.withResolvers<{ status: number }>();
    finish.push(resolve);
    return promise;
  });
  const first = await hub.connection(0);
  first.socket.send(hello);
  first.socket.send(`call ${JSON.stringify({ id: probeId(), name: 'status' })}`);
  await expect.poll(() => signals.length).toBe(1);
  expect(signals[0]?.aborted).toBe(false);
  first.socket.close(1000);
  await expect.poll(() => signals[0]?.aborted).toBe(true);

  const second = await hub.connection(1);
  second.socket.send(hello);
  second.socket.send(`probe ${probeId()}`);
  await second.next('reply');
  finish[0]?.({ status: 200 });
  second.socket.send(`call ${JSON.stringify({ id: probeId(), name: 'status' })}`);
  await expect.poll(() => signals.length).toBe(2);
  await Bun.sleep(50);
  expect(second.frames).toEqual([]);
  expect(agent.opened).toEqual([1]);

  agent.stop();
  await expect.poll(() => signals[1]?.aborted).toBe(true);
}, 10000);
