import { setTimeout as sleep } from 'node:timers/promises';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import { programHost } from '../contract-suite.js';
import { localExecutor } from '../local.js';
import {
  BrokenSessionError,
  InvalidCallError,
  openRemoteExecutor,
  SessionEndedError,
  VersionMismatchError,
} from './client.js';
import { memoryChannel } from './memory.js';
import { serveExecutor } from './server.js';

const hello = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ kind: 'hello', version: '1.0.0', home: '/home/user', ...fields });

/**
 * A server the test plays by hand: it sends what the test gives it and reads the client's lines.
 * `next` resolves with the next line the client sends, or undefined once the client ends.
 */
function fakeServer() {
  const { channel, server } = memoryChannel();
  const lines = server.input[Symbol.asyncIterator]();
  return {
    channel,
    send: server.send,
    end: server.end,
    next: async () => {
      const read = await lines.next();
      return read.done === true ? undefined : JSON.parse(read.value);
    },
  };
}

/** The error a promise rejects with; fails the test when it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return expect.fail('expected a rejection');
}

describe('the client', () => {
  test('reads hello as a response, ignoring a field it does not know, and takes its home', async () => {
    const server = fakeServer();
    server.send(hello({ later: 'field' }));
    const session = await openRemoteExecutor(server.channel, '1.0.0');
    expect(session.executor.home).toBe('/home/user');
  });

  test('a version mismatch stops the client before any call', async () => {
    const server = fakeServer();
    server.send(hello({ version: '2.0.0' }));
    const error = await rejection(openRemoteExecutor(server.channel, '1.0.0'));
    expect(error).toBeInstanceOf(VersionMismatchError);
    expect(error).toMatchObject({ expected: '1.0.0', served: '2.0.0' });
    expect(await server.next()).toBeUndefined();
  });

  test('a hello it cannot read, or a home that is not a path as the rule gives it, breaks the session', async () => {
    for (const first of ['not json', hello({ home: 'relative' }), hello({ home: '/a/../b' })]) {
      const server = fakeServer();
      server.send(first);
      expect(await rejection(openRemoteExecutor(server.channel, '1.0.0'))).toBeInstanceOf(
        BrokenSessionError,
      );
      expect(await server.next()).toBeUndefined();
    }
  });

  test('a stream that ends before hello rejects the session', async () => {
    const server = fakeServer();
    server.end();
    expect(await rejection(openRemoteExecutor(server.channel, '1.0.0'))).toBeInstanceOf(
      SessionEndedError,
    );
  });

  test('sends each call checked, with env as ordered pairs that keep __proto__, and reads its answer', async () => {
    const server = fakeServer();
    server.send(hello());
    const { executor } = await openRemoteExecutor(server.channel, '1.0.0');
    const env = Object.fromEntries([
      ['__proto__', 'p'],
      ['B', 'b'],
    ]);
    const running = executor.run('env', ['-0'], { cwd: '/w', env });
    expect(await server.next()).toEqual({
      id: 0,
      method: 'run',
      program: 'env',
      args: ['-0'],
      options: {
        cwd: '/w',
        env: [
          ['__proto__', 'p'],
          ['B', 'b'],
        ],
      },
    });
    server.send(
      JSON.stringify({ id: 0, ok: true, value: { code: 0, stdout: 'o', stderr: '' }, extra: 1 }),
    );
    expect(await running).toEqual({ code: 0, stdout: 'o', stderr: '' });
  });

  test('turns each value back into what the method resolves', async () => {
    const server = fakeServer();
    server.send(hello());
    const { executor } = await openRemoteExecutor(server.channel, '1.0.0');
    const run = executor.run('none', []);
    const read = executor.readFile('/f');
    const missing = executor.readFile('/g');
    const wrote = executor.writeFile('/h', new Uint8Array([0, 255]), 0o600);
    const calls = [
      await server.next(),
      await server.next(),
      await server.next(),
      await server.next(),
    ];
    expect(calls[3]).toMatchObject({
      method: 'writeFile',
      content: { base64: 'AP8=' },
      mode: 0o600,
    });
    server.send(JSON.stringify({ id: 3, ok: true, value: null }));
    server.send(JSON.stringify({ id: 2, ok: true, value: null }));
    server.send(JSON.stringify({ id: 1, ok: true, value: { base64: 'AP8=' } }));
    server.send(JSON.stringify({ id: 0, ok: true, value: null }));
    expect(await run).toBeUndefined();
    expect(await read).toEqual(new Uint8Array([0, 255]));
    expect(await missing).toBeNull();
    expect(await wrote).toBeUndefined();
  });

  test('a failure rejects with its message and its Node.js error code', async () => {
    const server = fakeServer();
    server.send(hello());
    const { executor } = await openRemoteExecutor(server.channel, '1.0.0');
    const writing = executor.writeFile('/d', 'x', 0o644);
    await server.next();
    server.send(
      JSON.stringify({
        id: 0,
        ok: false,
        error: { message: 'EISDIR: is a folder', code: 'EISDIR' },
      }),
    );
    await expect(writing).rejects.toMatchObject({ message: 'EISDIR: is a folder', code: 'EISDIR' });
  });

  test('a call that fails callSchema rejects alone and is never sent', async () => {
    const server = fakeServer();
    server.send(hello());
    const { executor } = await openRemoteExecutor(server.channel, '1.0.0');
    expect(await rejection(executor.writeFile('/f', 'x', -1))).toBeInstanceOf(InvalidCallError);
    expect(await rejection(executor.writeFile('/f', 'x', 1.5))).toBeInstanceOf(InvalidCallError);
    const listing = executor.list('/d');
    expect(await server.next()).toMatchObject({ method: 'list', path: '/d' });
    server.send(JSON.stringify({ id: 2, ok: true, value: ['a'] }));
    expect(await listing).toEqual(['a']);
  });

  test('a value that fits no valueSchemas entry ends the session and rejects every pending call', async () => {
    const server = fakeServer();
    server.send(hello());
    const session = await openRemoteExecutor(server.channel, '1.0.0');
    const listing = session.executor.list('/d');
    const stat = session.executor.stat('/e');
    await server.next();
    await server.next();
    server.send(JSON.stringify({ id: 0, ok: true, value: { not: 'a list' } }));
    const error = await rejection(listing);
    expect(error).toBeInstanceOf(SessionEndedError);
    expect((error as Error).cause).toBeInstanceOf(BrokenSessionError);
    expect(await rejection(stat)).toBeInstanceOf(SessionEndedError);
    expect(await rejection(session.ended)).toBeInstanceOf(BrokenSessionError);
    expect(await server.next()).toBeUndefined();
    expect(await rejection(session.executor.list('/d'))).toBeInstanceOf(SessionEndedError);
  });

  test('an answer to no pending call, or a line that is not an answer, ends the session', async () => {
    for (const line of [JSON.stringify({ id: 9, ok: true, value: null }), 'garbage']) {
      const server = fakeServer();
      server.send(hello());
      const session = await openRemoteExecutor(server.channel, '1.0.0');
      const listing = session.executor.list('/d');
      await server.next();
      server.send(line);
      expect(await rejection(listing)).toBeInstanceOf(SessionEndedError);
      expect(await rejection(session.ended)).toBeInstanceOf(BrokenSessionError);
    }
  });

  test('a lost stream rejects every pending call, and the session ends', async () => {
    const server = fakeServer();
    server.send(hello());
    const session = await openRemoteExecutor(server.channel, '1.0.0');
    const listing = session.executor.list('/d');
    await server.next();
    server.end();
    expect(await rejection(listing)).toBeInstanceOf(SessionEndedError);
    await session.ended;
  });

  test('closing ends what the client sends, waits for the answers, and refuses later calls', async () => {
    const server = fakeServer();
    server.send(hello());
    const session = await openRemoteExecutor(server.channel, '1.0.0');
    const listing = session.executor.list('/d');
    await server.next();
    const closed = session.close();
    expect(await server.next()).toBeUndefined();
    server.send(JSON.stringify({ id: 0, ok: true, value: ['a'] }));
    server.end();
    await closed;
    expect(await listing).toEqual(['a']);
    expect(await rejection(session.executor.list('/d'))).toBeInstanceOf(SessionEndedError);
  });

  test('closing resolves a run it cancels with the exit code its program ends with', async () => {
    const home = makeScratchDirectory('client');
    const { channel, server } = memoryChannel();
    const served = (async () => {
      try {
        await serveExecutor({
          version: '1.0.0',
          executor: (signal) => localExecutor(programHost(home), signal),
          input: server.input,
          send: server.send,
        });
      } finally {
        server.end();
      }
    })();
    const session = await openRemoteExecutor(channel, '1.0.0');
    const running = session.executor.run('/bin/sleep', ['30']);
    await sleep(50);
    await session.close();
    expect((await running)?.code).toBe(143);
    await served;
  });

  test('a call or an answer too large for one message fails alone, and the session goes on', async () => {
    const home = makeScratchDirectory('client');
    const { channel, server } = memoryChannel();
    const limit = 4096;
    const served = (async () => {
      try {
        await serveExecutor({
          version: '1.0.0',
          executor: (signal) => localExecutor(programHost(home), signal),
          input: server.input,
          send: server.send,
          lineLimit: limit,
        });
      } finally {
        server.end();
      }
    })();
    const session = await openRemoteExecutor(channel, '1.0.0', limit);
    const big = 'x'.repeat(limit);
    expect(await rejection(session.executor.writeFile(`${home}/big`, big, 0o644))).toBeInstanceOf(
      InvalidCallError,
    );
    await session.executor.writeFile(`${home}/small`, 'small', 0o644);
    await session.executor.run('/bin/sh', ['-c', 'head -c 5000 /dev/zero > big'], { cwd: home });
    expect(await rejection(session.executor.readFile(`${home}/big`))).toMatchObject({
      code: 'EFBIG',
    });
    expect(await session.executor.list(home)).toEqual(['big', 'small']);
    await session.close();
    await served;
  });
});
