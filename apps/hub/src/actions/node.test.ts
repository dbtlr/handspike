import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash } from '@handspike/api/credential.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { pairingBundleSchema } from '@handspike/api/pairing.js';
import { makeScratchDirectory } from '@handspike/service/scratch-directory.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { hub } from '../application.js';
import { credentialStore } from '../database/credentials.js';
import { hubCredentials } from '../database/hub-credentials.js';
import { openDatabase } from '../database/open.js';

let scratch = '';
let database = '';

beforeEach(() => {
  scratch = makeScratchDirectory();
  database = join(scratch, 'hub.db');
});

afterEach(() => {
  rmSync(scratch, { recursive: true });
});

const nodeA = nodeIdentitySchema.parse('node-a');
const origin = 'http://hub.example.com:7420';

const run = async (argv: string[], fields: Partial<MockFields> = {}) => {
  const mock = mockProcess({
    argv,
    env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_URL: origin },
    ...fields,
  });
  return { code: await hub.run({ process: mock }), mock };
};

// Reads the Hub's database in a connection of the test's own.
function withDatabase<T>(
  read: (store: ReturnType<typeof credentialStore>, hubCredential: string | undefined) => T,
): T {
  const opened = openDatabase(database);
  try {
    return read(credentialStore(opened), hubCredentials(opened).get(nodeA));
  } finally {
    opened.close();
  }
}

test('node pair writes the pairing bundle alone to stdout, as JSON', async () => {
  const { code, mock } = await run(['node', 'pair', 'node-a']);
  expect(code).toBe(0);
  const bundle = pairingBundleSchema.parse(JSON.parse(mock.stdout.text));
  expect(bundle.node).toBe('node-a');
  expect(bundle.hub).toBe(origin);
  withDatabase((store, hubCredential) => {
    expect(store.callerFor(credentialHash(bundle.agent_credential))).toEqual({
      kind: 'agent',
      node: 'node-a',
    });
    expect(store.callerFor(credentialHash(bundle.cli_credential))?.kind).toBe('cli');
    expect(bundle.hub_credential_sha256).toBe(credentialHash(hubCredential ?? ''));
    expect(mock.stdout.text).not.toContain(hubCredential);
  });
});

test('node pair says which Node it paired on stderr, and never a credential', async () => {
  const { mock } = await run(['node', 'pair', 'node-a']);
  const bundle = pairingBundleSchema.parse(JSON.parse(mock.stdout.text));
  expect(mock.stderr.text).toContain('node-a');
  expect(mock.stderr.text).toContain(origin);
  for (const secret of [bundle.agent_credential, bundle.cli_credential, 'hs_']) {
    expect(mock.stderr.text).not.toContain(secret);
  }
});

test('node pair takes the database and the Hub origin from its options', async () => {
  const other = join(scratch, 'other.db');
  const { code, mock } = await run(
    ['node', 'pair', 'node-a', '--database', other, '--hub-url', 'https://hub.example.com'],
    { env: {} },
  );
  expect(code).toBe(0);
  expect(pairingBundleSchema.parse(JSON.parse(mock.stdout.text)).hub).toBe(
    'https://hub.example.com',
  );
  database = other;
  withDatabase((store) => {
    expect(store.node(nodeA)).toBeDefined();
  });
});

test('node pair needs the Hub origin, and refuses one that is not an origin', async () => {
  expect(
    (await run(['node', 'pair', 'node-a'], { env: { HANDSPIKE_HUB_DATABASE: database } })).code,
  ).toBe(2);
  const { code, mock } = await run([
    'node',
    'pair',
    'node-a',
    '--hub-url',
    'http://hub.example.com/api',
  ]);
  expect(code).toBe(2);
  expect(mock.stdout.text).toBe('');
});

test('node pair refuses a Node name that is not a lower-case DNS label', async () => {
  const { code, mock } = await run(['node', 'pair', 'Node_A']);
  expect(code).toBe(2);
  expect(mock.stdout.text).toBe('');
});

test('node revoke ends the Node’s credentials and says so', async () => {
  const paired = await run(['node', 'pair', 'node-a']);
  const bundle = pairingBundleSchema.parse(JSON.parse(paired.mock.stdout.text));
  const { code, mock } = await run(['node', 'revoke', 'node-a']);
  expect(code).toBe(0);
  expect(mock.stdout.text).toBe('');
  expect(mock.stderr.text).toContain('Revoked node-a');
  withDatabase((store, hubCredential) => {
    expect(store.callerFor(credentialHash(bundle.agent_credential))).toBeUndefined();
    expect(store.callerFor(credentialHash(bundle.cli_credential))).toBeUndefined();
    expect(hubCredential).toBeUndefined();
  });
});

test('node revoke of a revoked Node says it already was', async () => {
  await run(['node', 'pair', 'node-a']);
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
