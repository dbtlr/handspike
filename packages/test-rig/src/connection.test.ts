import {
  newCredential,
  authorizationHeader,
  authorizationHeaderName,
} from '@handspike/api/credential.js';
import { hubClient } from '@handspike/api/hub-client.js';
import { connectionPath, statePath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { connectAgent, openAgentSocket } from '@handspike/service/agent-connection.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, onTestFinished, test, vi } from 'vite-plus/test';

import { proofHandlers, refusedSocket } from './proof-guest.js';
import { proofIdentity, proofNode, serveProof } from './proof-hub.js';

const hostname = '127.0.0.1';
const version = '0.0.0';

// A new Hub identity: the anchor a caller is given, and a serving certificate for `name`.
const identity = (name = hostname) => proofIdentity(name, makeScratchDirectory('connection'));

async function fixture() {
  const { anchor, tls } = await identity();
  const agent = newCredential('agent');
  const cli = newCredential('cli');
  const hub = serveProof({ agent, cli, hostname, tls, version });
  onTestFinished(() => hub.stop());
  const origin = `https://${hostname}:${hub.port}`;
  return { agent, cli, hub, origin, peer: verifiedHub(origin, anchor.certificate) };
}

test('only the CLI credential reads its Node state over a verified connection', async () => {
  const { agent, cli, origin, peer } = await fixture();
  const state = (credential: string) =>
    hubClient({ credential, fetch: peer.fetch, origin, version }).state();
  await expect(state(cli)).resolves.toMatchObject({ node: 'node-a' });
  await expect(state(agent)).rejects.toMatchObject({ problem: { kind: 'unauthenticated' } });
  expect(() => verifiedHub(origin.replace('https:', 'http:'), 'unused')).toThrow();
  const other = verifiedHub(origin, (await identity()).anchor.certificate);
  await expect(
    hubClient({ credential: cli, fetch: other.fetch, origin, version }).state(),
  ).rejects.toMatchObject({ problem: { kind: 'unreachable' } });
});

test('the Hub delivers immediately on the outbound connection and refuses concurrent probes', async () => {
  const { agent, peer, hub } = await fixture();
  await expect(hub.probe(proofNode)).rejects.toThrow('offline');
  const client = connectAgent(peer, agent, version, proofHandlers(agent));
  onTestFinished(client.stop);
  await expect.poll(() => hub.connected(proofNode)).toBe(true);
  const first = hub.probe(proofNode);
  await expect(hub.probe(proofNode)).rejects.toThrow('busy');
  await first;
  client.stop();
  await expect.poll(() => hub.connected(proofNode)).toBe(false);
});

test('upgrade checks version, then bearer, then the Agent role', async () => {
  const { agent, cli, origin, peer } = await fixture();
  const status = async (path: string, caller: string, credential: string) =>
    (
      await peer.fetch(origin + path, {
        headers: {
          [authorizationHeaderName]: authorizationHeader(credential),
          [versionHeader]: caller,
        },
      })
    ).status;
  expect(await status(connectionPath, 'agent/1.0.0', cli)).toBe(426);
  expect(await status(connectionPath, 'agent/0.0.0', cli)).toBe(401);
  expect(await status(connectionPath, 'cli/0.0.0', cli)).toBe(404);
  expect(await status(statePath, 'agent/0.0.0', agent)).toBe(404);
});

test('replacement fails the old probe and a mismatched reply cannot settle a new one', async () => {
  const { agent, hub, peer } = await fixture();
  // Dials as an Agent that answers only the Hub's opening probe, so a later probe stays pending.
  async function dial() {
    const socket = openAgentSocket(peer, agent, version);
    onTestFinished(() => socket.terminate());
    let answered = false;
    socket.addEventListener('message', ({ data }) => {
      const frame = String(data);
      if (!answered && frame.startsWith('probe ')) {
        answered = true;
        socket.send(`reply ${frame.slice(6)}`);
      }
    });
    const opened = Promise.withResolvers<void>();
    socket.addEventListener('open', () => opened.resolve());
    socket.addEventListener('error', () => opened.reject(new Error('dial failed')));
    await opened.promise;
    await expect.poll(() => hub.connected(proofNode)).toBe(true);
    return socket;
  }
  await dial();
  const old = expect(hub.probe(proofNode)).rejects.toThrow('disconnected');
  const current = await dial();
  await old;
  vi.useFakeTimers();
  try {
    const pending = expect(hub.probe(proofNode)).rejects.toThrow('timeout');
    current.send(`reply ${crypto.randomUUID()}`);
    await Bun.sleep(20);
    vi.advanceTimersByTime(5000);
    await pending;
    expect(hub.connected(proofNode)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
}, 2000);

test('a missed heartbeat removes the connection at the next check', async () => {
  const { agent, hub, peer } = await fixture();
  vi.useFakeTimers();
  try {
    const client = connectAgent(peer, agent, version, proofHandlers(agent));
    onTestFinished(client.stop);
    for (let i = 0; i < 100 && !hub.connected(proofNode); i++) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- let the real TLS handshake finish.
      await Bun.sleep(5);
    }
    expect(hub.connected(proofNode)).toBe(true);
    // Advance without yielding to the network, so no pong can reach the Hub.
    vi.advanceTimersByTime(29999);
    expect(hub.connected(proofNode)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(hub.connected(proofNode)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test('an unexpected certificate or name stops both callers before the Hub receives a call', async () => {
  const { anchor, tls } = await identity();
  let received = 0;
  const server = Bun.serve({
    fetch() {
      received++;
      return new Response('unexpected');
    },
    hostname,
    port: 0,
    tls,
  });
  onTestFinished(() => server.stop(true));
  const origin = `https://${hostname}:${server.port}`;
  const other = verifiedHub(origin, (await identity()).anchor.certificate);
  const mismatch = verifiedHub(origin.replace(hostname, 'localhost'), anchor.certificate);
  async function check(peer: typeof other) {
    const socket = openAgentSocket(peer, newCredential('agent'), version);
    const ended = Promise.withResolvers<void>();
    socket.addEventListener('close', () => ended.resolve());
    await ended.promise;
    await expect(peer.fetch(peer.origin, {})).rejects.toThrow();
  }
  await Promise.all([check(other), check(mismatch)]);
  expect(received).toBe(0);
});

test('neither client follows a redirect, even to the same Hub', async () => {
  const { anchor, tls } = await identity();
  const paths: string[] = [];
  const server = Bun.serve({
    fetch(request) {
      const path = new URL(request.url).pathname;
      paths.push(path);
      return path === '/second'
        ? new Response('unexpected')
        : Response.redirect(new URL('/second', request.url).href, 302);
    },
    hostname,
    port: 0,
    tls,
  });
  onTestFinished(() => server.stop(true));
  const origin = `https://${hostname}:${server.port}`;
  const peer = verifiedHub(origin, anchor.certificate);
  await expect(peer.fetch(origin + statePath, {})).rejects.toThrow();
  const socket = openAgentSocket(peer, newCredential('agent'), version);
  const ended = Promise.withResolvers<void>();
  socket.addEventListener('close', () => ended.resolve());
  await ended.promise;
  expect(paths).toEqual([statePath, connectionPath]);
});

test('the guest distinguishes an unavailable Hub from either expected WebSocket refusal', async () => {
  const { agent, cli, hub, origin, peer } = await fixture();
  const other = verifiedHub(origin, (await identity()).anchor.certificate);
  expect(await refusedSocket(other, agent, version, 'certificate')).toBe(true);
  expect(await refusedSocket(peer, cli, version, 'caller')).toBe(true);
  expect(await refusedSocket(peer, cli, version, 'certificate')).toBe(false);
  await hub.stop();
  expect(await refusedSocket(other, agent, version, 'certificate')).toBe(false);
  expect(await refusedSocket(peer, cli, version, 'caller')).toBe(false);
});
