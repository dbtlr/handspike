import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { pairing } from '@handspike/api/connection.js';
import { startHub } from '@handspike/hub/src/hub.js';
import { readStatus, request } from '@handspike/service/operator.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { handspike } from 'handspike/src/application.js';
import { expect, onTestFinished, test } from 'vite-plus/test';

import { agent } from './application.js';
import { connectAgent } from './connection.js';

async function setup() {
  const state = makeScratchDirectory('contact');
  let hub = await startHub(state, '127.0.0.1:0', runOpenssl);
  const listen = new URL(hub.origin).host;
  const controller = new AbortController();
  onTestFinished(async () => {
    controller.abort();
    await hub.stop();
  });
  await request(state, 'node-a');
  const file = join(state, 'pairings', 'node-a.json');
  const pair = pairing.parse(JSON.parse(readFileSync(file, 'utf8')));
  const restart = async () => {
    hub = await startHub(state, listen, runOpenssl);
  };
  const first = async () => (await readStatus(state))[0]!;
  return { controller, file, first, pair, restart, state, stop: () => hub.stop() };
}
const wait = { interval: 30, timeout: 8000 };

test('the operator sees a fresh heartbeat, disconnect and reconnect across both restarts', async () => {
  const { state, pair, file, first, stop, restart, controller } = await setup();
  const proc = mockProcess({ argv: ['serve', '--pairing', file] });
  const listening = agent.run({ process: proc });
  try {
    await expect.poll(async () => (await first()).status, wait).toBe('connected');
    const cli = mockProcess({ argv: ['status', '--state', state] });
    expect(await handspike.run({ process: cli }), cli.stderr.text).toBe(0);
    expect(JSON.parse(cli.stdout.text)).toEqual([
      { lastSeen: expect.any(String), node: 'node-a', status: 'connected' },
    ]);
  } finally {
    proc.signals.raise('SIGINT');
    await listening;
  }
  await expect.poll(async () => (await first()).status, wait).toBe('disconnected');
  const previous = await first();
  await stop();
  await expect(readStatus(state)).rejects.toThrow();
  await restart();
  expect(await first()).toEqual(previous);
  connectAgent(pair, controller.signal);
  await expect.poll(async () => (await first()).status, wait).toBe('connected');
  const before = (await first()).lastSeen;
  await stop();
  await restart();
  await expect
    .poll(async () => {
      const row = await first();
      return row.status === 'connected' && row.lastSeen !== before;
    }, wait)
    .toBe(true);
}, 30000);

test('an Agent can start while the Hub is unavailable', async () => {
  const { pair, stop, restart, controller, first } = await setup();
  await stop();
  connectAgent(pair, controller.signal);
  await Bun.sleep(100);
  await restart();
  await expect.poll(async () => (await first()).status, wait).toBe('connected');
}, 30000);

test('the Agent credential cannot read status, pair another Node or authorize a different secret', async () => {
  const { pair, first, state } = await setup();
  const peer = verifiedHub(pair.origin, pair.anchor);
  const headers = { authorization: `Bearer ${pair.token}` };
  expect((await peer.fetch('/status', { headers })).status).toBe(401);
  expect((await peer.fetch('/inventory/sample', { headers })).status).toBe(401);
  expect((await peer.fetch('/inventory/sample', { headers, method: 'POST' })).status).toBe(401);
  expect((await peer.fetch('/pair/node-b', { headers, method: 'POST' })).status).toBe(401);
  const res = await peer.fetch('/agent/node-a', {
    headers: { authorization: `Bearer ${'0'.repeat(64)}` },
  });
  expect(res.status).toBe(401);
  expect(await first()).toEqual({ lastSeen: null, node: 'node-a', status: 'unreported' });
  const bad = join(state, 'bad');
  writeFileSync(bad, 'invalid', { mode: 0o600 });
  expect(await agent.run({ process: mockProcess({ argv: ['serve', '--pairing', bad] }) })).not.toBe(
    0,
  );
}, 30000);

test('a new socket must send its own heartbeat even when replacing a connected Agent', async () => {
  const { pair, first } = await setup();
  const { tls } = verifiedHub(pair.origin, pair.anchor);
  async function open() {
    const socket = new WebSocket(`${pair.origin.replace('https:', 'wss:')}/agent/node-a`, {
      headers: { authorization: `Bearer ${pair.token}` },
      tls,
    });
    const ready = Promise.withResolvers<void>();
    socket.addEventListener('open', () => ready.resolve(), { once: true });
    socket.addEventListener('error', () => ready.reject(new Error('connection failed')), {
      once: true,
    });
    await ready.promise;
    return socket;
  }
  const old = await open();
  expect((await first()).status).toBe('unreported');
  old.send('heartbeat');
  await expect.poll(async () => (await first()).status, wait).toBe('connected');
  const lastSeen = (await first()).lastSeen;
  const next = await open();
  try {
    await expect.poll(() => old.readyState, wait).toBe(WebSocket.CLOSED);
    expect(await first()).toEqual({ lastSeen, node: 'node-a', status: 'disconnected' });
    next.send('heartbeat');
    await expect.poll(async () => (await first()).status, wait).toBe('connected');
  } finally {
    next.terminate();
  }
}, 30000);

test('silence expires a live socket without erasing its last heartbeat', async () => {
  const { pair, first } = await setup();
  const { tls } = verifiedHub(pair.origin, pair.anchor);
  const socket = new WebSocket(`${pair.origin.replace('https:', 'wss:')}/agent/node-a`, {
    headers: { authorization: `Bearer ${pair.token}` },
    tls,
  });
  socket.addEventListener('open', () => socket.send('heartbeat'));
  try {
    await expect.poll(async () => (await first()).status, wait).toBe('connected');
    const { lastSeen } = await first();
    await expect
      .poll(() => socket.readyState, { interval: 150, timeout: 22000 })
      .toBe(WebSocket.CLOSED);
    expect(await first()).toEqual({ lastSeen, node: 'node-a', status: 'disconnected' });
  } finally {
    socket.terminate();
  }
}, 30000);
