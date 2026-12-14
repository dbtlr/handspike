import { createInterface } from 'node:readline';

import { hubClient, HubRequestError } from '@handspike/api/hub-client.js';
import { connectAgent, openAgentSocket } from '@handspike/service/agent-connection.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { z } from 'zod';

const setupSchema = z.object({
  agent: z.string(),
  cert: z.string(),
  cli: z.string(),
  origin: z.string(),
  other: z.string(),
  version: z.string(),
});

async function refusedSocket(
  peer: ReturnType<typeof verifiedHub>,
  credential: string,
  version: string,
) {
  const socket = openAgentSocket(peer, credential, version);
  const refused = Promise.withResolvers<boolean>();
  socket.addEventListener('open', () => {
    refused.resolve(false);
    socket.terminate();
  });
  socket.addEventListener('close', () => refused.resolve(true));
  return refused.promise;
}

async function run() {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const setup = await lines.next();
  if (setup.done) {
    throw new Error('missing setup');
  }
  const { agent, cli, cert, other, origin, version } = setupSchema.parse(JSON.parse(setup.value));
  const peer = verifiedHub(origin, cert);
  const unexpected = verifiedHub(origin, other);
  async function state(target: typeof peer, credential: string) {
    return hubClient({ credential, fetch: target.fetch, origin, version }).state({
      signal: AbortSignal.timeout(5000),
    });
  }
  async function refusedState(target: typeof peer, credential: string, kind: string) {
    try {
      await state(target, credential);
      return false;
    } catch (error) {
      return error instanceof HubRequestError && error.problem.kind === kind;
    }
  }
  function refusedPlaintext() {
    try {
      verifiedHub(origin.replace('https:', 'http:'), cert);
      return false;
    } catch {
      return true;
    }
  }
  const { node } = await state(peer, cli);
  const checks = await Promise.all([
    Promise.resolve(refusedPlaintext()),
    refusedState(unexpected, cli, 'unreachable'),
    refusedState(peer, agent, 'unauthenticated'),
    refusedSocket(unexpected, agent, version),
    refusedSocket(peer, cli, version),
  ]);
  if (!checks.every(Boolean)) {
    throw new Error('refusal failed');
  }
  const client = connectAgent(peer, agent, version);
  try {
    if ((await lines.next()).value !== 'start') {
      throw new Error('missing start');
    }
    const start = performance.now();
    const cpu = process.cpuUsage();
    await lines.next();
    const { user, system } = process.cpuUsage(cpu);
    const idleMs = Math.round(performance.now() - start);
    console.log(
      JSON.stringify({
        cpuUs: user + system,
        idleMs,
        node,
        refusals: checks.length,
        rssBytes: process.memoryUsage().rss,
      }),
    );
  } finally {
    client.stop();
  }
}

// Keep the input and any exception details off the test runner's output.
try {
  await run();
} catch {
  process.exitCode = 1;
}
