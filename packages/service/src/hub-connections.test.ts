import { credentialHashSchema } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { hubConnections } from './hub-connections.js';
import type { ConnectionData } from './hub-connections.js';

// The Hub's side of the Agent connection, on a real WebSocket listener with a client that answers
// probes as the Agent does.

const nodeA = nodeIdentitySchema.parse('node-a');
const credentialHash = credentialHashSchema.parse('a'.repeat(64));

function serve(links: ReturnType<typeof hubConnections>, data: ConnectionData) {
  const server = Bun.serve<ConnectionData>({
    fetch: (request, listener) =>
      listener.upgrade(request, { data }) ? undefined : new Response(null, { status: 400 }),
    hostname: '127.0.0.1',
    port: 0,
    websocket: links.websocket,
  });
  onTestFinished(() => server.stop(true));
  return server;
}

// An Agent that answers each probe, and records how its connection closed.
async function agent(port: number | undefined, { answers = true } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const closed = Promise.withResolvers<number>();
  socket.addEventListener('message', (event) => {
    const text = String(event.data);
    if (answers && text.startsWith('probe ')) {
      socket.send(`reply ${text.slice(6)}`);
    }
  });
  socket.addEventListener('close', (event) => closed.resolve(event.code));
  onTestFinished(() => socket.close());
  const opened = Promise.withResolvers<void>();
  socket.addEventListener('open', () => opened.resolve());
  await opened.promise;
  return { closed: closed.promise };
}

function recorder() {
  const events: string[] = [];
  return {
    events,
    record: {
      closed: () => events.push('closed'),
      opened: (_connection: string, node: string) => events.push(`opened ${node}`),
      ready: () => events.push('ready'),
    },
  };
}

test('a recorded connection is probed when it opens, and recorded ready once it answers', async () => {
  const { events, record } = recorder();
  const links = hubConnections({ record });
  const server = serve(links, nodeA);
  await agent(server.port);
  await expect.poll(() => events).toEqual(['opened node-a', 'ready']);
});

test('a connection that does not answer its first probe is open but not ready', async () => {
  const { events, record } = recorder();
  const links = hubConnections({ record });
  const server = serve(links, nodeA);
  await agent(server.port, { answers: false });
  await expect.poll(() => links.connected(nodeA)).toBe(true);
  await Bun.sleep(50);
  expect(events).toEqual(['opened node-a']);
});

test('a closed connection is recorded closed', async () => {
  const { events, record } = recorder();
  const links = hubConnections({ record });
  const server = serve(links, nodeA);
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  socket.addEventListener('message', (event) => {
    socket.send(`reply ${String(event.data).slice(6)}`);
  });
  await expect.poll(() => events).toEqual(['opened node-a', 'ready']);
  socket.close();
  await expect.poll(() => events).toEqual(['opened node-a', 'ready', 'closed']);
  expect(links.connected(nodeA)).toBe(false);
});

test('the check closes a connection whose credential the Hub no longer accepts', async () => {
  const { events, record } = recorder();
  let accepted = true;
  const links = hubConnections({ accepts: () => accepted, checkEvery: 20, record });
  const server = serve(links, { credentialHash, node: nodeA });
  const { closed } = await agent(server.port);
  await expect.poll(() => events).toEqual(['opened node-a', 'ready']);
  accepted = false;
  expect(await closed).toBe(1008);
  expect(links.connected(nodeA)).toBe(false);
  expect(events).toEqual(['opened node-a', 'ready', 'closed']);
});

test('a probe first checks the credential, and closes a connection it no longer accepts', async () => {
  let accepted = true;
  const links = hubConnections({ accepts: () => accepted });
  const server = serve(links, { credentialHash, node: nodeA });
  const { closed } = await agent(server.port);
  await expect.poll(() => links.connected(nodeA)).toBe(true);
  await links.probe(nodeA);
  accepted = false;
  await expect(links.probe(nodeA)).rejects.toThrow('credential');
  expect(await closed).toBe(1008);
});

test('without a record, opening sends no probe, so a caller probes alone', async () => {
  const links = hubConnections();
  const server = serve(links, nodeA);
  await agent(server.port);
  await expect.poll(() => links.connected(nodeA)).toBe(true);
  await expect(links.probe(nodeA)).resolves.toBeUndefined();
});
