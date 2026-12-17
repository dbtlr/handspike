import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { sha256 } from '../../capture/files.js';
import { describeExecutorContract, localFixture, programHost } from '../contract-suite.js';
import type { Subject } from '../contract-suite.js';
import { localExecutor } from '../local.js';
import { openRemoteExecutor } from './client.js';
import { memoryChannel } from './memory.js';
import type { MemoryServerEnd } from './memory.js';
import { serveExecutor } from './server.js';

/**
 * Serves the local executor of a fixture's home on the server's end, as the far machine's
 * `executor` command does, and ends the server's output when the session is over. Resolves with
 * what the server threw, or undefined, so a failure surfaces where the test awaits it.
 */
async function serveFixture(home: string, server: MemoryServerEnd): Promise<unknown> {
  try {
    await serveExecutor({
      version: '1.0.0',
      executor: (signal) => localExecutor(programHost(home), signal),
      input: server.input,
      send: server.send,
    });
    return undefined;
  } catch (error) {
    return error;
  } finally {
    server.end();
  }
}

/** The protocol's client, served the local executor in memory, as the far machine serves it. */
async function memorySubject(): Promise<Subject> {
  const fixture = localFixture();
  const { channel, server } = memoryChannel();
  const served = serveFixture(fixture.home, server);
  const session = await openRemoteExecutor(channel, '1.0.0');
  return {
    ...fixture,
    executor: session.executor,
    close: async () => {
      await session.close();
      const failure = await served;
      if (failure !== undefined) {
        throw failure;
      }
    },
  };
}

describeExecutorContract('the remote executor, served in memory', memorySubject);

test('a fresh pairing check sends only proof, even with a malformed store or an unfinished request', async () => {
  const { home } = localFixture();
  const { channel, server } = memoryChannel();
  const lines: string[] = [];
  const served = serveFixture(home, {
    ...server,
    send: (line) => {
      lines.push(line);
      server.send(line);
    },
  });
  const session = await openRemoteExecutor(channel, '1.0.0');
  const secret = 'fixture-agent-credential';
  const hubHash = 'a'.repeat(64);
  const challenge = 'b'.repeat(64);
  const path = join(home, 'credentials.json');
  try {
    writeFileSync(
      path,
      JSON.stringify({
        node: 'node-a',
        agent_credential: secret,
        hub_credential_sha256: hubHash,
        hub_origin: 'https://hub.example.com',
      }),
    );
    const proof = await session.executor.pairingProof(home, challenge);
    expect(proof).toBe(sha256(JSON.stringify([challenge, 'node-a', sha256(secret), hubHash])));
    expect(await session.executor.pairingProof(home, 'c'.repeat(64))).not.toBe(proof);
    const invalid = join(home, 'invalid');
    mkdirSync(invalid);
    writeFileSync(join(invalid, 'credentials.json'), secret);
    expect(await session.executor.pairingProof(invalid, challenge)).toBeNull();
    writeFileSync(join(home, 'pairing-request.json'), '{}');
    expect(await session.executor.pairingProof(home, challenge)).toBeNull();
    expect(
      lines
        .slice(1)
        .every((line) => /^\{"id":\d+,"ok":true,"value":(?:"[a-f0-9]{64}"|null)\}$/u.test(line)),
    ).toBe(true);
  } finally {
    await session.close();
    expect(await served).toBeUndefined();
  }
});
