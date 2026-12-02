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
