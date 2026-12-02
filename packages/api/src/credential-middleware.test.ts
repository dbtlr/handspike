import { Hono } from 'hono';
import { expect, test } from 'vite-plus/test';

import { credentialCheck } from './credential-middleware.js';
import type { CredentialVariables } from './credential-middleware.js';
import { authorizationHeader, credentialHash, newCredential } from './credential.js';
import type { CredentialKind } from './credential.js';
import { versionCheck } from './version-middleware.js';
import { hubPolicy, versionHeader } from './version.js';

// A receiver in the Hub's place that knows one Agent credential and one CLI credential of node-a.
const agentCredential = newCredential('agent');
const cliCredential = newCredential('cli');
const callers = new Map<string, { node: string; kind: CredentialKind }>([
  [credentialHash(agentCredential), { kind: 'agent', node: 'node-a' }],
  [credentialHash(cliCredential), { kind: 'cli', node: 'node-a' }],
]);

const seen: { credential: string; kind: CredentialKind }[] = [];

const app = new Hono<{ Variables: CredentialVariables<{ node: string; kind: CredentialKind }> }>();
app.use(
  '*',
  versionCheck(hubPolicy('0.5.2')),
  credentialCheck((credential, kind) => {
    seen.push({ credential, kind });
    return callers.get(credentialHash(credential));
  }),
);
app.get('/who', (context) => context.json(context.get('caller')));

const ask = (version: string | undefined, authorization: string | undefined) =>
  app.request('/who', {
    headers: {
      ...(version === undefined ? {} : { [versionHeader]: version }),
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
  });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
}

test('an accepted credential passes, and the handler reads the caller', async () => {
  const response = await ask('agent/0.5.2', authorizationHeader(agentCredential));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ kind: 'agent', node: 'node-a' });
});

test('the version check answers before the credential check', async () => {
  expect((await ask(undefined, authorizationHeader(agentCredential))).status).toBe(426);
  expect((await ask('agent/0.1.0', undefined)).status).toBe(426);
});

test.each([
  ['missing', undefined],
  ['empty', ''],
  ['another scheme', `Basic ${agentCredential}`],
  ['malformed', 'Bearer hs_agent_short'],
  ['unknown', authorizationHeader(newCredential('agent'))],
])('a %s credential is refused with the fixed answer', async (_why, authorization) => {
  await expectRefused(await ask('agent/0.5.2', authorization));
});

test('a credential whose kind is not the sender program is refused without asking', async () => {
  seen.length = 0;
  await expectRefused(await ask('agent/0.5.2', authorizationHeader(cliCredential)));
  await expectRefused(await ask('cli/0.5.2', authorizationHeader(agentCredential)));
  expect(seen).toEqual([]);
});

test('the callback receives the credential and the kind the sender names', async () => {
  seen.length = 0;
  const response = await ask('cli/0.5.0', authorizationHeader(cliCredential));
  expect(response.status).toBe(200);
  expect(seen).toEqual([{ credential: cliCredential, kind: 'cli' }]);
});
