import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { hubStatusSchema } from '@handspike/api/status.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import type { HubCaller } from '../database/credentials.js';
import { hubApp as makeHubApp } from './app.js';
import type { HubAppSettings } from './app.js';

const ready = () => undefined;

// The credentials the Hub in these tests accepts: an Agent's and a CLI's, both of node-a.
const agentCredential = newCredential('agent');
const cliCredential = newCredential('cli');
const nodeA = nodeIdentitySchema.parse('node-a');
const callers = new Map<CredentialHash, HubCaller>([
  [credentialHash(agentCredential), { kind: 'agent', node: nodeA }],
  [credentialHash(cliCredential), { kind: 'cli', node: nodeA }],
]);
const authenticate: HubAppSettings['authenticate'] = (credential) =>
  callers.get(credentialHash(credential));

const hubApp = (settings: Omit<HubAppSettings, 'authenticate'>) =>
  makeHubApp({ authenticate, ...settings });

test('health answers 200 when the Hub is ready, without the version header', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/health');
  expect(response.status).toBe(200);
  expect(healthAnswerSchema.parse(await response.json())).toEqual({
    program: 'hub',
    status: 'ok',
    version: '0.5.2',
  });
});

test('health answers 503 with the cause when the Hub is not ready', async () => {
  const app = hubApp({ readiness: () => 'The database is at migration 0.', version: '0.5.2' });
  const response = await app.request('/api/v1/health');
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    cause: 'The database is at migration 0.',
    program: 'hub',
    status: 'unavailable',
    version: '0.5.2',
  });
});

test('health reads readiness on every request', async () => {
  let cause: string | undefined = 'down.';
  const app = hubApp({ readiness: () => cause, version: '0.5.2' });
  expect((await app.request('/api/v1/health')).status).toBe(503);
  cause = undefined;
  expect((await app.request('/api/v1/health')).status).toBe(200);
});

test('another API path without the header is answered 426', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/anything');
  expect(response.status).toBe(426);
  expect(versionUnsupportedSchema.parse(await response.json())).toMatchObject({
    code: 'version_unsupported',
    receiver: 'hub/0.5.2',
    sender: null,
  });
});

test('another API path inside the window with no route is answered 404 as JSON', async () => {
  const app = hubApp({ readiness: ready, version: '0.5.2' });
  const response = await app.request('/api/v1/anything', {
    headers: { Authorization: authorizationHeader(cliCredential), [versionHeader]: 'cli/0.5.0' },
  });
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test('a path outside the API prefix is a plain 404', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/elsewhere');
  expect(response.status).toBe(404);
});

// Asks the Hub at 0.5.2 for its status, as `sender` presenting `authorization`.
const askStatus = (sender: string | undefined, authorization: string | undefined) =>
  hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/status', {
    headers: {
      ...(sender === undefined ? {} : { [versionHeader]: sender }),
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
  });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
}

test.each([
  ['agent/0.5.2', agentCredential, 'agent'],
  ['cli/0.5.0', cliCredential, 'cli'],
] as const)('status answers %s with its Node and kind', async (sender, credential, kind) => {
  const response = await askStatus(sender, authorizationHeader(credential));
  expect(response.status).toBe(200);
  expect(hubStatusSchema.parse(await response.json())).toEqual({
    caller: { kind, node: 'node-a' },
    program: 'hub',
    version: '0.5.2',
  });
});

test.each([
  ['missing', 'agent/0.5.2', undefined],
  ['malformed', 'agent/0.5.2', 'Bearer hs_agent_short'],
  ['of another scheme', 'agent/0.5.2', `Basic ${agentCredential}`],
  ['unknown', 'agent/0.5.2', authorizationHeader(newCredential('agent'))],
  ['a CLI credential sent as the Agent', 'agent/0.5.2', authorizationHeader(cliCredential)],
  ['an Agent credential sent as the CLI', 'cli/0.5.2', authorizationHeader(agentCredential)],
  ['a Hub credential', 'agent/0.5.2', authorizationHeader(newCredential('hub'))],
])('a credential that is %s gets the fixed 401', async (_why, sender, authorization) => {
  await expectRefused(await askStatus(sender, authorization));
});

test('the version check answers 426 before the credential is looked at', async () => {
  expect((await askStatus(undefined, authorizationHeader(agentCredential))).status).toBe(426);
  expect((await askStatus('agent/0.1.0', undefined)).status).toBe(426);
});

test('an API path with no route asks for a credential before it answers 404', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
    '/api/v1/anything',
    { headers: { [versionHeader]: 'cli/0.5.0' } },
  );
  await expectRefused(response);
});

test('health asks for no credential', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/health');
  expect(response.status).toBe(200);
});
