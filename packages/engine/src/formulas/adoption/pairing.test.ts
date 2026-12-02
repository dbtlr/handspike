import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../../capture/files.js';
import { operation } from '../../formula/formula.js';
import { describeOperation } from '../../formula/run.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import { adoptionFormulas } from './index.js';
import { agentPairing, readAgentStore } from './pairing.js';
import type { PairingInputs } from './pairing.js';

const agentCredential = 'hsa_agent-credential-0123456789';
const hubCredential = 'hsh_hub-credential-0123456789';
const store = {
  node: 'node-a',
  hub_origin: 'http://hub.example.com:7420',
  agent_credential: agentCredential,
  hub_credential_sha256: sha256(hubCredential),
};
const bundle = JSON.stringify({ ...store, hub_credential: hubCredential });

/** A home with the Agent's state folder, and an Agent whose `pair` writes the bundle's store. */
function fixture(pair: (input: string) => ReturnType<typeof ok> = () => ok()) {
  const root = makeScratchDirectory('pairing');
  const executor = rootedExecutor(root, {
    '/opt/agent': (args, options) => {
      const answer = pair(options?.input ?? '');
      if (answer.code === 0) {
        const { hub_credential: _, ...written } = JSON.parse(options?.input ?? '{}') as Record<
          string,
          string
        >;
        mkdirSync(args[2] ?? '', { recursive: true });
        writeFileSync(join(args[2] ?? '', 'credentials.json'), JSON.stringify(written));
      }
      return answer;
    },
  });
  const state = join(executor.home, '.local/state/handspike-agent/state');
  const inputs = (more: Partial<PairingInputs> = {}): PairingInputs => ({
    agent: '/opt/agent',
    state,
    node: 'node-a',
    hubOrigin: 'http://hub.example.com:7420',
    agentCredentialSha256: sha256(agentCredential),
    hubCredentialSha256: sha256(hubCredential),
    ...more,
  });
  const run = (more: Partial<PairingInputs> = {}) =>
    runWith(executor, [operation(agentPairing, inputs(more))], join(root, 'backups'));
  const paired = (content: unknown = store) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), JSON.stringify(content));
  };
  return { executor, inputs, paired, run, state };
}

test('agent.pairing is the managed account’s, named for the Node it pairs', () => {
  const { inputs } = fixture();
  const op = operation(agentPairing, inputs());
  expect(op.id).toBe(`agent.pairing:${inputs().node}`);
  expect([agentPairing.privilege, agentPairing.version]).toEqual(['user', 1]);
  expect(() => operation(agentPairing, inputs({ agent: 'agent' }))).toThrow();
  expect(() => operation(agentPairing, inputs({ state: '~/state' }))).toThrow();
  expect(() => operation(agentPairing, inputs({ hubCredentialSha256: 'abc' }))).toThrow();
});

test('an unpaired Agent is paired with the bundle on its standard input', async () => {
  const given: string[] = [];
  const { executor, run, state } = fixture((input) => {
    given.push(input);
    return ok();
  });
  const [result] = await run({ bundle });
  expect(result?.status).toBe('completed');
  expect(given).toEqual([bundle]);
  expect(executor.calls).toEqual([['/opt/agent', 'pair', '--state', state]]);
  expect(JSON.parse(readFileSync(join(state, 'credentials.json'), 'utf8'))).toEqual(store);
});

test('an Agent paired with these credentials holds, with or without the bundle', async () => {
  const { executor, paired, run } = fixture();
  paired();
  expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect((await run({ bundle }))[0]).toMatchObject({ status: 'completed' });
  expect(executor.calls).toEqual([]);
});

test('an Agent paired otherwise, with no bundle, fails without running pair, naming no credential', async () => {
  const { executor, paired, run } = fixture();
  paired({ ...store, agent_credential: 'hsa_another-credential-000000' });
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('the Agent holds credentials the Hub did not issue');
  expect(result?.detail).not.toContain('hsa_');
  expect(executor.calls).toEqual([]);
});

test('an unpaired Agent with no bundle fails', async () => {
  const { run } = fixture();
  expect((await run())[0]?.status).toBe('failed');
});

test('a pair that fails fails the operation with its standard error, and no bundle shows', async () => {
  const { run } = fixture(() => fails(78, 'The Agent is running; stop it, then pair it.'));
  const [result] = await run({ bundle });
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('The Agent is running');
  expect(result?.detail).not.toContain(hubCredential);
  expect(result?.detail).not.toContain(agentCredential);
});

test('the bundle is dropped from what an operator sees', () => {
  const { inputs } = fixture();
  const op = operation(agentPairing, inputs({ bundle }));
  expect(agentPairing.redact?.(inputs({ bundle }))).not.toHaveProperty('bundle');
  expect(describeOperation(adoptionFormulas, op)).not.toContain(hubCredential);
});

test('a credential store it cannot read is an unknown shape, whose findings name no credential', async () => {
  for (const content of ['not json', '[]', JSON.stringify({ ...store, node: 7 })]) {
    const { run, state } = fixture();
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), content);
    const [result] = await run({ bundle });
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(result?.detail).not.toContain(agentCredential);
  }
});

test('the store reads as missing, paired with its credential as a hash, or unknown', async () => {
  const { executor, paired, state } = fixture();
  expect(await readAgentStore(executor, state)).toEqual({ kind: 'missing' });
  paired({ other: 1 });
  expect(await readAgentStore(executor, state)).toEqual({ kind: 'missing' });
  paired();
  expect(await readAgentStore(executor, state)).toEqual({
    kind: 'paired',
    node: 'node-a',
    hubOrigin: 'http://hub.example.com:7420',
    agentCredentialSha256: sha256(agentCredential),
    hubCredentialSha256: sha256(hubCredential),
  });
  paired({ ...store, node: 7 });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
  // What the Agent's own reader refuses is unknown here too: an empty credential, a hash that is not one.
  paired({ ...store, agent_credential: '' });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
  paired({ ...store, hub_credential_sha256: `${sha256('')}x` });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
});
