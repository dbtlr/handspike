import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { credentialHash, newCredential } from '@handspike/api/credential.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { agent } from '../application.js';
import { readCredentials } from '../state/credentials.js';
import { agentStatePaths, lockStateFolder, prepareStateFolder } from '../state/folder.js';

const uid = process.getuid?.() ?? 0;
let scratch = '';
let home = '';
let state = '';
let cliFile = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-pair');
  home = join(scratch, 'home');
  state = join(scratch, 'state');
  cliFile = join(home, '.local', 'state', 'handspike', 'credential.json');
});

const bundle = {
  agent_credential: newCredential('agent'),
  cli_credential: newCredential('cli'),
  hub_credential_sha256: credentialHash(newCredential('hub')),
  hub_origin: 'http://hub.example.com:7420',
  node: 'node-a',
};

const secrets = [bundle.agent_credential, bundle.cli_credential, bundle.hub_credential_sha256];

const run = async (stdin: string, fields: Partial<Pick<MockFields, 'env' | 'uid'>> = {}) => {
  const mock = mockProcess({
    argv: ['pair', '--state', state],
    env: { HOME: home },
    platform: 'linux',
    stdin,
    uid,
    ...fields,
  });
  return { code: await agent.run({ process: mock }), mock };
};

const mode = (path: string): number => statSync(path).mode & 0o777;

test('pair writes the credential store and the CLI credential file from the bundle', async () => {
  const { code } = await run(JSON.stringify(bundle));
  expect(code).toBe(0);
  expect(readCredentials(agentStatePaths(state).credentials)).toEqual({
    agent_credential: bundle.agent_credential,
    hub_credential_sha256: bundle.hub_credential_sha256,
    hub_origin: bundle.hub_origin,
    node: 'node-a',
  });
  expect(JSON.parse(readFileSync(cliFile, 'utf8'))).toEqual({
    credential: bundle.cli_credential,
    hub_origin: bundle.hub_origin,
    node: 'node-a',
  });
  expect(mode(cliFile)).toBe(0o600);
  expect(mode(join(home, '.local', 'state', 'handspike'))).toBe(0o700);
  expect(mode(agentStatePaths(state).credentials)).toBe(0o600);
  lockStateFolder(agentStatePaths(state)).release();
});

test('pair names the Node and the Hub, and never a credential or its hash', async () => {
  const { mock } = await run(JSON.stringify(bundle));
  expect(mock.stderr.text).toContain('node-a');
  expect(mock.stderr.text).toContain(bundle.hub_origin);
  expect(mock.stdout.text).toBe('');
  for (const secret of secrets) {
    expect(mock.stderr.text).not.toContain(secret);
  }
});

test('pair keeps every other key of the credential store, and replaces the pairing', async () => {
  prepareStateFolder(state, uid, process.platform, () => {});
  writeFileSync(
    agentStatePaths(state).credentials,
    JSON.stringify({
      agent_credential: newCredential('agent'),
      later_key: 'kept',
      node: 'node-old',
    }),
  );
  expect((await run(JSON.stringify(bundle))).code).toBe(0);
  expect(readCredentials(agentStatePaths(state).credentials)).toMatchObject({
    agent_credential: bundle.agent_credential,
    later_key: 'kept',
    node: 'node-a',
  });
});

test('pair drops the capture scope and the check-in interval the old pairing gave', async () => {
  prepareStateFolder(state, uid, process.platform, () => {});
  const paths = agentStatePaths(state);
  writeFileSync(paths.captureScope, JSON.stringify({ files: [], workspaceRoot: '~/old' }));
  writeFileSync(paths.checkInInterval, JSON.stringify({ seconds: 60 }));
  expect((await run(JSON.stringify(bundle))).code).toBe(0);
  expect(existsSync(paths.captureScope)).toBe(false);
  expect(existsSync(paths.checkInInterval)).toBe(false);
  expect(existsSync(paths.credentials)).toBe(true);
});

test('pair under XDG_STATE_HOME still writes the CLI credential file under the home, where the CLI reads it', async () => {
  const xdg = join(scratch, 'xdg');
  expect(
    (await run(JSON.stringify(bundle), { env: { HOME: home, XDG_STATE_HOME: xdg } })).code,
  ).toBe(0);
  expect(existsSync(cliFile)).toBe(true);
  expect(existsSync(join(xdg, 'handspike', 'credential.json'))).toBe(false);
});

test.each([
  ['node', 'Node A'],
  ['hub_origin', 'hub.example.com'],
  ['agent_credential', bundle.cli_credential],
  ['cli_credential', bundle.agent_credential],
  ['hub_credential_sha256', newCredential('hub')],
])(
  'a bundle with a bad %s fails naming the field, never the value, and writes nothing',
  async (field, value) => {
    const { code, mock } = await run(JSON.stringify({ ...bundle, [field]: value }));
    expect(code).toBe(65);
    expect(mock.stderr.text).toContain(`no valid ${field}`);
    for (const secret of [...secrets, value]) {
      expect(mock.stderr.text).not.toContain(secret);
    }
    expect(existsSync(state)).toBe(false);
    expect(existsSync(cliFile)).toBe(false);
  },
);

test('a bundle that is not JSON fails without echoing it', async () => {
  const { code, mock } = await run(`not json ${bundle.agent_credential}`);
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('not a JSON object');
  expect(mock.stderr.text).not.toContain(bundle.agent_credential);
});

test('pair with nothing on stdin fails as a bundle that is not JSON, and writes nothing', async () => {
  const { code, mock } = await run('');
  expect(code).toBe(65);
  expect(mock.stderr.text).toContain('not a JSON object');
  expect(existsSync(state)).toBe(false);
});

test('pair refuses root and touches nothing', async () => {
  const { code, mock } = await run(JSON.stringify(bundle), { uid: 0 });
  expect(code).toBe(77);
  expect(mock.stderr.text).toContain('The Agent never runs as root.');
  expect(existsSync(state)).toBe(false);
  expect(existsSync(cliFile)).toBe(false);
});

test('pair fails at once while the Agent holds the state folder, and writes nothing', async () => {
  const lock = lockStateFolder(prepareStateFolder(state, uid, process.platform, () => {}));
  try {
    const { code, mock } = await run(JSON.stringify(bundle));
    expect(code).toBe(75);
    expect(mock.stderr.text).toContain('Another Agent is already running');
  } finally {
    lock.release();
  }
  expect(readCredentials(agentStatePaths(state).credentials)).toEqual({});
  expect(existsSync(cliFile)).toBe(false);
});
