import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../../capture/files.js';
import type { RunResult } from '../../executor/executor.js';
import { operation } from '../../formula/formula.js';
import { describeOperation } from '../../formula/run.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';
import { adoptionFormulas } from './index.js';
import { agentPairing, askToPair, readAgentStore } from './pairing.js';
import type { PairingInputs } from './pairing.js';

const agentCredential = 'hsa_agent-credential-0123456789';
const hubCredential = 'hsh_hub-credential-0123456789';
const hubOrigin = 'https://hub.example.com:7420';
const store = {
  node: 'node-a',
  hub_origin: hubOrigin,
  agent_credential: agentCredential,
  hub_credential_sha256: sha256(hubCredential),
};
// A pairing code of plain symbols, so only the formula's own handling keeps it out of a detail.
const code = 'ZZZZ-YYYY-XXXX-WWWW';
const paired = (): RunResult =>
  ok(JSON.stringify({ hub_origin: hubOrigin, node: 'node-a', state: 'paired' }));
const pending = (): RunResult =>
  ok(
    JSON.stringify({
      code,
      expires_at: '2026-12-14T12:15:00.000Z',
      hub_origin: hubOrigin,
      node: 'node-a',
      state: 'pending',
    }),
  );

/**
 * A home with the Agent's state folder, and an Agent whose `pair` answers as `pair` says, writing
 * the store and removing its pairing request file when it answers paired, as the Agent's `pair` does once its pairing request is approved.
 */
function fixture(pair: (args: readonly string[]) => RunResult = paired) {
  const root = makeScratchDirectory('pairing');
  const executor = rootedExecutor(root, {
    '/opt/agent': (args) => {
      const answer = pair(args);
      if (answer.code === 0 && answer.stdout.includes('"paired"')) {
        const folder = args[args.indexOf('--state') + 1] ?? '';
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'credentials.json'), JSON.stringify(store));
        rmSync(join(folder, 'pairing-request.json'), { force: true });
      }
      return answer;
    },
  });
  const state = join(executor.home, '.local/state/handspike-agent/state');
  const inputs = (more: Partial<PairingInputs> = {}): PairingInputs => ({
    agent: '/opt/agent',
    state,
    node: 'node-a',
    hubOrigin,
    agentCredentialSha256: sha256(agentCredential),
    hubCredentialSha256: sha256(hubCredential),
    ...more,
  });
  const run = (more: Partial<PairingInputs> = {}) =>
    runWith(executor, [operation(agentPairing, inputs(more))], join(root, 'backups'));
  const holds = (content: unknown = store) => {
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), JSON.stringify(content));
  };
  return { executor, holds, inputs, run, state };
}

test('agent.pairing is the managed account’s, named for the Node it pairs', () => {
  const { inputs } = fixture();
  const op = operation(agentPairing, inputs());
  expect(op.id).toBe(`agent.pairing:${inputs().node}`);
  expect([agentPairing.privilege, agentPairing.version]).toEqual(['user', 3]);
  expect(() => operation(agentPairing, inputs({ agent: 'agent' }))).toThrow();
  expect(() => operation(agentPairing, inputs({ state: '~/state' }))).toThrow();
  expect(() => operation(agentPairing, inputs({ hubCredentialSha256: 'abc' }))).toThrow();
  expect(() => operation(agentPairing, Object.assign(inputs(), { bundle: '{}' }))).toThrow();
});

test('an Agent whose pairing request the Hub approved is finished by pair, which never waits', async () => {
  const { executor, run, state } = fixture();
  const [result] = await run();
  expect(result).toMatchObject({ status: 'completed', detail: 'paired the Agent as node-a' });
  expect(executor.calls).toEqual([
    ['/opt/agent', 'pair', '--hub', hubOrigin, '--node', 'node-a', '--state', state, '--no-wait'],
  ]);
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'paired', hubOrigin });
});

test('an Agent paired with these credentials holds, without running pair', async () => {
  const { executor, holds, run } = fixture();
  holds();
  expect((await run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([]);
});

test('an Agent whose store holds the pairing but whose pairing request is unfinished is finished by pair', async () => {
  const { executor, holds, run, state } = fixture();
  holds();
  writeFileSync(join(state, 'pairing-request.json'), '{}');
  expect(await readAgentStore(executor, state)).toEqual({ kind: 'unfinished' });
  const [result] = await run();
  expect(result).toMatchObject({ status: 'completed', detail: 'paired the Agent as node-a' });
  expect(executor.calls).toHaveLength(1);
  expect(existsSync(join(state, 'pairing-request.json'))).toBe(false);
});

test('a pairing request still pending fails the operation, and its code shows nowhere', async () => {
  const { run } = fixture(pending);
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('not approved');
  expect(JSON.stringify(result)).not.toContain(code);
});

test('a pair that fails fails the operation with its standard error alone', async () => {
  const { run } = fixture(() => ({
    code: 75,
    stderr: 'The Agent is running; stop it, then pair it.',
    stdout: JSON.stringify({ code, state: 'pending' }),
  }));
  const [result] = await run();
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('The Agent is running');
  expect(result?.detail).not.toContain(code);
});

test('an Agent that pairs with other credentials than the Hub holds fails verification', async () => {
  const { run } = fixture();
  const [result] = await run({ agentCredentialSha256: sha256('another') });
  expect(result?.status).toBe('failed');
  expect(result?.detail).not.toContain(agentCredential);
});

test('askToPair reads pair’s answer: paired, pending with its code, or failed without either', async () => {
  const ask = async (answer: RunResult) => {
    const { executor, inputs } = fixture(() => answer);
    return askToPair(executor, inputs());
  };
  expect(await ask(paired())).toEqual({ kind: 'paired' });
  expect(await ask(pending())).toEqual({ code, kind: 'pending' });
  const refused = await ask(
    fails(69, 'The Hub at https://hub.example.com:7420 could not be reached'),
  );
  expect(refused).toMatchObject({ kind: 'failed' });
  expect(refused.kind === 'failed' ? refused.detail : '').toContain('could not be reached');
  const garbled = await ask(ok(`{"state":"pending","code":"${code}"`));
  expect(garbled).toMatchObject({ kind: 'failed' });
  expect(JSON.stringify(garbled)).not.toContain(code);
});

test('nothing the operator sees names a credential', () => {
  const { inputs } = fixture();
  const op = operation(agentPairing, inputs());
  expect(describeOperation(adoptionFormulas, op)).not.toContain(hubCredential);
});

test('a credential store it cannot read is an unknown shape, whose findings name no credential', async () => {
  for (const content of ['not json', '[]', JSON.stringify({ ...store, node: 7 })]) {
    const { executor, run, state } = fixture();
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, 'credentials.json'), content);
    const [result] = await run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(result?.detail).not.toContain(agentCredential);
    expect(executor.calls).toEqual([]);
  }
});

test('the store reads as missing, paired with its credential as a hash, or unknown', async () => {
  const { executor, holds, state } = fixture();
  expect(await readAgentStore(executor, state)).toEqual({ kind: 'missing' });
  holds({ other: 1 });
  expect(await readAgentStore(executor, state)).toEqual({ kind: 'missing' });
  holds();
  expect(await readAgentStore(executor, state)).toEqual({
    kind: 'paired',
    node: 'node-a',
    hubOrigin,
    agentCredentialSha256: sha256(agentCredential),
    hubCredentialSha256: sha256(hubCredential),
  });
  holds({ ...store, node: 7 });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
  // What the Agent's own reader refuses is unknown here too: an empty credential, a hash that is not one.
  holds({ ...store, agent_credential: '' });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
  holds({ ...store, hub_credential_sha256: `${sha256('')}x` });
  expect(await readAgentStore(executor, state)).toMatchObject({ kind: 'unknown' });
});
