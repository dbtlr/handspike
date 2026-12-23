import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import type { NodeIdentity } from '@handspike/api/identity.js';
import { newPairingCode, pairingSignature, sha256OfDer } from '@handspike/api/pairing.js';
import type { PairingCode } from '@handspike/api/pairing.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { hubTrustAnchor } from '../store/trust-anchor.js';

let scratch = '';
let database = '';
let anchorSha256 = '';

// The Hub's database as `serve` leaves it, with its trust anchor: the node commands open an
// existing one only.
async function makeDatabase(path: string): Promise<string> {
  const opened = openDatabase(path);
  try {
    const anchor = await hubTrustAnchor(opened, runOpenssl);
    return sha256OfDer(new X509Certificate(anchor.certificate).raw);
  } finally {
    opened.close();
  }
}

beforeEach(async () => {
  scratch = makeScratchDirectory('hub-node');
  database = join(scratch, 'hub.db');
  anchorSha256 = await makeDatabase(database);
});

const nodeA = nodeIdentitySchema.parse('node-a');

const run = async (argv: string[], fields: Partial<MockFields> = {}) => {
  const mock = mockProcess({ argv, env: { HANDSPIKE_HUB_DATABASE: database }, ...fields });
  return { code: await hub.run({ process: mock }), mock };
};

// Reads the Hub's database in a connection of the test's own.
function withDatabase<T>(
  read: (store: ReturnType<typeof nodeCredentials>, hubCredential: string | undefined) => T,
): T {
  const opened = openDatabase(database);
  try {
    return read(nodeCredentials(opened), hubCredentials(opened).get(nodeA));
  } finally {
    opened.close();
  }
}

/** An Agent's pairing request, posted to the Hub's database as `serve` takes it. */
function agentAsks(node: NodeIdentity = nodeA, code: PairingCode = newPairingCode()) {
  const agentCredential = newCredential('agent');
  const cliCredential = newCredential('cli');
  const signed = {
    agentCredentialSha256: credentialHash(agentCredential),
    anchorSha256,
    cliCredentialSha256: credentialHash(cliCredential),
    node,
  };
  const opened = openDatabase(database);
  try {
    pairingRequests(opened).post(
      {
        agent_credential_sha256: signed.agentCredentialSha256,
        cli_credential_sha256: signed.cliCredentialSha256,
        node,
        signature: pairingSignature(code, signed),
      },
      new Date().toISOString(),
    );
  } finally {
    opened.close();
  }
  return { agentCredential, cliCredential, code };
}

// Every form of `code` a message could quote it in.
const codeForms = (code: string) => [code, code.replaceAll('-', ''), code.toLowerCase()];

function expectNoCode(mock: { stdout: { text: string }; stderr: { text: string } }, code: string) {
  for (const form of codeForms(code)) {
    expect(mock.stdout.text).not.toContain(form);
    expect(mock.stderr.text).not.toContain(form);
  }
}

test('node requests lists each pending pairing request with what the Hub holds under its identity', async () => {
  agentAsks();
  const { code, mock } = await run(['node', 'requests']);
  expect(code).toBe(0);
  const [listed] = JSON.parse(mock.stdout.text) as { number: number; node: string; held: string }[];
  expect(listed).toMatchObject({ held: 'nothing', node: 'node-a' });
  expect(mock.stderr.text).toContain(`${listed?.number}: node-a, arrived at`);
  expect(mock.stderr.text).toContain('holds nothing');
});

test('node requests with none pending says so', async () => {
  const { code, mock } = await run(['node', 'requests']);
  expect(code).toBe(0);
  expect(JSON.parse(mock.stdout.text)).toEqual([]);
  expect(mock.stderr.text).toContain('No pending pairing requests.');
});

test('node approve pairs the Node with the credentials its Agent made, and never prints the code', async () => {
  const asked = agentAsks();
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', asked.code]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('Approved the pairing request of node-a');
  expectNoCode(mock, asked.code);
  withDatabase((store, hubCredential) => {
    expect(store.callerFor(credentialHash(asked.agentCredential))).toEqual({
      kind: 'agent',
      node: 'node-a',
    });
    expect(store.callerFor(credentialHash(asked.cliCredential))?.kind).toBe('cli');
    expect(hubCredential).toBeDefined();
    expect(mock.stderr.text).not.toContain(hubCredential);
  });
});

test('node approve reads the code whatever its case, hyphens and spaces', async () => {
  const asked = agentAsks();
  const typed = asked.code.toLowerCase().replaceAll('-', ' ');
  expect((await run(['node', 'approve', 'node-a', '--code', typed])).code).toBe(0);
});

test('node approve refuses a text that is not a code without quoting it', async () => {
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', 'secret-ish-text']);
  expect(code).toBe(64);
  expect(mock.stderr.text).toContain('not a pairing code');
  expect(mock.stderr.text).not.toContain('secret-ish-text');
});

test('node approve of a code given before says it is spent', async () => {
  const asked = agentAsks();
  await run(['node', 'approve', 'node-a', '--code', asked.code]);
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', asked.code]);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('given to the Hub before, so it is spent');
  expectNoCode(mock, asked.code);
});

test('node approve of a code no pairing request was made with says nothing was recorded', async () => {
  agentAsks();
  const wrong = newPairingCode();
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', wrong]);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('No pairing request the Hub holds for node-a');
  expect(mock.stderr.text).toContain('Nothing was recorded');
  expectNoCode(mock, wrong);
});

test('node approve of a code two pairing requests were made with refuses both', async () => {
  const code = newPairingCode();
  agentAsks(nodeA, code);
  agentAsks(nodeA, code);
  const approved = await run(['node', 'approve', 'node-a', '--code', code]);
  expect(approved.code).toBe(65);
  expect(approved.mock.stderr.text).toContain('more than one pairing request for node-a');
  const listed = await run(['node', 'requests']);
  expect(JSON.parse(listed.mock.stdout.text)).toEqual([]);
});

test('node approve of a code whose pairing request ended says it ended and is spent', async () => {
  const asked = agentAsks();
  const number = String(
    (JSON.parse((await run(['node', 'requests'])).mock.stdout.text) as { number: number }[])[0]
      ?.number,
  );
  await run(['node', 'refuse', number]);
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', asked.code]);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('has ended');
  expect(mock.stderr.text).toContain('now spent');
});

test('node approve of a paired Node needs --replace, which then replaces its pairing', async () => {
  const opened = openDatabase(database);
  const old = pairForTest(opened, nodeA, new Date().toISOString());
  opened.close();
  const asked = agentAsks();
  const refused = await run(['node', 'approve', 'node-a', '--code', asked.code]);
  expect(refused.code).toBe(65);
  expect(refused.mock.stderr.text).toContain('node-a is paired');
  expect(refused.mock.stderr.text).toContain('--replace');
  const { code, mock } = await run([
    'node',
    'approve',
    'node-a',
    '--code',
    asked.code,
    '--replace',
  ]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('earlier credentials no longer work');
  withDatabase((store) => {
    expect(store.callerFor(credentialHash(old.agentCredential))).toBeUndefined();
    expect(store.callerFor(credentialHash(asked.agentCredential))).toBeDefined();
  });
});

test('node approve says the pairing is made, and names no address for the Agent', async () => {
  const asked = agentAsks();
  const { code, mock } = await run(['node', 'approve', 'node-a', '--code', asked.code]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain(
    "Approved the pairing request of node-a: the Hub accepts its Agent and CLI. The Agent's pair finishes the pairing when it next reads its pairing request.",
  );
  expect(mock.stderr.text).not.toMatch(/https?:\/\/|address/);
});

test('node approve refuses --agent-url as an unknown option, and pairs nothing', async () => {
  const asked = agentAsks();
  const { code, mock } = await run([
    'node',
    'approve',
    'node-a',
    '--code',
    asked.code,
    '--agent-url',
    'http://node-a.example.com:7421',
  ]);
  expect(code).toBe(2);
  expect(mock.stderr.text).toContain('--agent-url');
  expectNoCode(mock, asked.code);
  withDatabase((store) => {
    expect(store.node(nodeA)).toBeUndefined();
  });
});

test('node refuse ends a pending pairing request, and its code then approves nothing', async () => {
  const asked = agentAsks();
  const listed = JSON.parse((await run(['node', 'requests'])).mock.stdout.text) as {
    number: number;
  }[];
  const { code, mock } = await run(['node', 'refuse', String(listed[0]?.number)]);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('of node-a');
  expect(JSON.parse((await run(['node', 'requests'])).mock.stdout.text)).toEqual([]);
  expect((await run(['node', 'approve', 'node-a', '--code', asked.code])).code).toBe(65);
});

test('node refuse of a number that names no pending pairing request fails, naming it', async () => {
  const { code, mock } = await run(['node', 'refuse', '42']);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('No pending pairing request has the number 42');
});

test('node refuse takes only a whole number', async () => {
  expect((await run(['node', 'refuse', 'node-a'])).code).toBe(2);
});

test.each([
  [['revoke', 'node-a']],
  [['approve', 'node-a', '--code', 'K7QM-D2XP-0A9R-TNCH']],
  [['refuse', '1']],
  [['requests']],
])('node %j refuses a database that does not exist, and creates none', async (command) => {
  const missing = join(scratch, 'missing.db');
  const { code, mock } = await run(['node', ...command, '--database', missing]);
  expect(code).toBe(66);
  expect(mock.stdout.text).toBe('');
  expect(mock.stderr.text).toContain(missing);
  expect(existsSync(missing)).toBe(false);
});

test('node pair is gone', async () => {
  expect((await run(['node', 'pair', 'node-a'])).code).toBe(2);
});

test('node revoke ends the Node’s credentials and says so', async () => {
  const asked = agentAsks();
  await run(['node', 'approve', 'node-a', '--code', asked.code]);
  const { code, mock } = await run(['node', 'revoke', 'node-a']);
  expect(code).toBe(0);
  expect(mock.stdout.text).toBe('');
  expect(mock.stderr.text).toContain('Revoked node-a');
  withDatabase((store, hubCredential) => {
    expect(store.callerFor(credentialHash(asked.agentCredential))).toBeUndefined();
    expect(store.callerFor(credentialHash(asked.cliCredential))).toBeUndefined();
    expect(hubCredential).toBeUndefined();
  });
});

// Leaves node-a owed an apply that did not reach it.
function oweWork() {
  const opened = openDatabase(database);
  try {
    behindStore(opened).mark(
      nodeA,
      'unreached',
      'It was away.',
      undefined,
      '2026-12-01T00:00:00.000Z',
    );
  } finally {
    opened.close();
  }
}

test('the commands that end a pairing say what they set aside', async () => {
  const first = agentAsks();
  const paired = await run(['node', 'approve', 'node-a', '--code', first.code]);
  expect(paired.mock.stderr.text).not.toContain('no longer behind');
  oweWork();
  const again = agentAsks();
  const replaced = await run(['node', 'approve', 'node-a', '--code', again.code, '--replace']);
  const said =
    'node-a is no longer behind. The Hub sends it nothing that an earlier apply left, until you apply again.';
  expect(replaced.mock.stderr.text).toContain(said);
  oweWork();
  const revoked = await run(['node', 'revoke', 'node-a']);
  expect(revoked.mock.stderr.text).toContain(said);
});

test('node revoke of a revoked Node says it already was', async () => {
  const asked = agentAsks();
  await run(['node', 'approve', 'node-a', '--code', asked.code]);
  await run(['node', 'revoke', 'node-a']);
  const { code, mock } = await run(['node', 'revoke', 'node-a']);
  expect(code).toBe(0);
  expect(mock.stderr.text).toContain('already revoked');
});

test('node revoke of a Node the Hub never paired fails, naming it', async () => {
  const { code, mock } = await run(['node', 'revoke', 'node-a']);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('The Hub has never paired node-a');
});
