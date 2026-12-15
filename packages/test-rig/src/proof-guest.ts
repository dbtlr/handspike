import { createInterface } from 'node:readline';

import { credentialHash } from '@handspike/api/credential.js';
import { hubClient, HubRequestError } from '@handspike/api/hub-client.js';
import { connectAgent, openAgentSocket } from '@handspike/service/agent-connection.js';
import type { AgentHandlers } from '@handspike/service/agent-connection.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { z } from 'zod';

const setupSchema = z.object({
  agent: z.string(),
  anchor: z.string(),
  cli: z.string(),
  origin: z.string(),
  other: z.string(),
  version: z.string(),
});

/**
 * The Hub credential of a proof, made from its Agent credential so the guest needs no third value
 * to check the Hub's hello. Only a proof may do this: a pairing makes each credential at random.
 */
export function proofHubCredential(agent: string): string {
  return `hs_hub_${agent.slice('hs_agent_'.length)}`;
}

/** What the proof's Agent does on its connection: it checks the hello and serves no call. */
export function proofHandlers(agent: string): AgentHandlers {
  return {
    hubCredentialHash: credentialHash(proofHubCredential(agent)),
    serve: async () => ({ body: { code: 'not_found' }, status: 404 }),
  };
}

export async function refusedSocket(
  peer: ReturnType<typeof verifiedHub>,
  credential: string,
  version: string,
  expected: 'certificate' | 'caller',
) {
  const socket = openAgentSocket(peer, credential, version);
  const refused = Promise.withResolvers<boolean>();
  socket.addEventListener('open', () => {
    refused.resolve(false);
    socket.terminate();
  });
  // Bun reports both refusals and network failures as close 1006. Only the
  // error event distinguishes them. A refused upgrade has no HTTP status field.
  // A serving certificate names its anchor by key identifier, so a certificate of
  // another anchor finds no issuer among the one anchor the caller holds.
  socket.addEventListener('error', (event) => {
    const error: unknown = event.error;
    refused.resolve(
      expected === 'certificate'
        ? error instanceof Error &&
            'code' in error &&
            error.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
        : event.message.endsWith('Expected 101 status code: 401'),
    );
  });
  socket.addEventListener('close', () => refused.resolve(false));
  return refused.promise;
}

async function run() {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const setup = await lines.next();
  if (setup.done) {
    throw new Error('missing setup');
  }
  const { agent, anchor, cli, other, origin, version } = setupSchema.parse(JSON.parse(setup.value));
  const peer = verifiedHub(origin, anchor);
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
      verifiedHub(origin.replace('https:', 'http:'), anchor);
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
    refusedSocket(unexpected, agent, version, 'certificate'),
    refusedSocket(peer, cli, version, 'caller'),
  ]);
  if (!checks.every(Boolean)) {
    throw new Error('refusal failed');
  }
  const client = connectAgent(peer, agent, version, proofHandlers(agent));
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
if (import.meta.main) {
  try {
    await run();
  } catch {
    process.exitCode = 1;
  }
}
