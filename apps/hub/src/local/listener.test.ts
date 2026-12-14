import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { listenLocally, LocalSocketError } from './listener.js';

// The local socket's listener, on real Unix sockets in a scratch folder.

const answer = () => new Response('ok');

test('a socket that cannot be bound fails naming its path', () => {
  const socket = join(makeScratchDirectory('socket'), 'gone', 'hub.sock');
  expect(() => listenLocally(socket, answer)).toThrow(LocalSocketError);
  expect(() => listenLocally(socket, answer)).toThrow(socket);
});

test('a socket path past the operating systems’ limit that cannot be bound names the limit', () => {
  const socket = join(makeScratchDirectory('socket'), 'x'.repeat(110), 'hub.sock');
  expect(() => listenLocally(socket, answer)).toThrow(
    /limited to 103 bytes on macOS and 107 on Linux, and this one has \d+/u,
  );
});

test('the listener answers on its socket, and removes the file when it closes', async () => {
  const socket = join(makeScratchDirectory('socket'), 'hub.sock');
  const listener = listenLocally(socket, answer);
  const reply = await fetch('http://localhost/', { unix: socket });
  expect(await reply.text()).toBe('ok');
  await listener.close();
  expect(await Bun.file(socket).exists()).toBe(false);
});
