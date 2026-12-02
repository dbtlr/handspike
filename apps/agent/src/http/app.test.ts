import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import type { Pairing } from '../state/credentials.js';
import { agentApp } from './app.js';
import type { Readiness } from './app.js';

const ready: Readiness = () => undefined;

// The Hub credential this Agent holds the hash of, and its pairing.
const hubCredential = newCredential('hub');
const pairing: Pairing = {
  agentCredential: newCredential('agent'),
  hubCredentialSha256: credentialHash(hubCredential),
  hubOrigin: 'http://hub.example.com:7420',
  node: nodeIdentitySchema.parse('node-a'),
};
const instance = newInstanceIdentity();

const appWith = (readiness: Readiness, paired: Pairing | undefined) =>
  agentApp({ instance, pairing: paired, readiness, version: '0.5.2' });

const app = (readiness: Readiness = ready) => appWith(readiness, pairing);

// Calls the Agent as `header` presenting `authorization`, which is none when undefined.
const askWith = ({
  authorization,
  header,
  method,
  paired,
  path,
}: {
  readonly authorization: string | undefined;
  readonly header: string | undefined;
  readonly method: string;
  readonly paired: Pairing | undefined;
  readonly path: string;
}) =>
  appWith(ready, paired).request(path, {
    headers: {
      ...(header === undefined ? {} : { [versionHeader]: header }),
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
    method,
  });

// Calls the paired Agent presenting the Hub credential it holds the hash of.
const ask = (path: string, header?: string, method = 'GET') =>
  askWith({
    authorization: authorizationHeader(hubCredential),
    header,
    method,
    paired: pairing,
    path,
  });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
}

test('health answers 200 as the Agent when it is ready, without the version header', async () => {
  const response = await app().request('/api/v1/health');
  expect(response.status).toBe(200);
  expect(healthAnswerSchema.parse(await response.json())).toEqual({
    program: 'agent',
    status: 'ok',
    version: '0.5.2',
  });
});

test('health answers 503 with the cause when the log is not ready', async () => {
  const response = await app(() => 'The state-shift log is at migration 0.').request(
    '/api/v1/health',
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    cause: 'The state-shift log is at migration 0.',
    program: 'agent',
    status: 'unavailable',
    version: '0.5.2',
  });
});

test('health reads readiness on every request', async () => {
  let cause: string | undefined = 'down.';
  const each = app(() => cause);
  expect((await each.request('/api/v1/health')).status).toBe(503);
  cause = undefined;
  expect((await each.request('/api/v1/health')).status).toBe(200);
});

test('another API path takes the Hub at the Agent’s exact version, and has no route yet', async () => {
  const response = await ask('/api/v1/anything', 'hub/0.5.2');
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test.each(['hub/0.5.1', 'hub/0.6.0', 'hub/0.5.2-rc.1'])(
  'another API path refuses the Hub at %s with the Agent’s remedy',
  async (header) => {
    const response = await ask('/api/v1/anything', header);
    expect(response.status).toBe(426);
    const body = versionUnsupportedSchema.parse(await response.json());
    expect(body).toMatchObject({ receiver: 'agent/0.5.2', sender: header });
    expect(body.remedy).toContain('through the update call');
  },
);

test.each([undefined, 'cli/0.5.2', 'agent/0.5.2'])(
  'another API path refuses the header %s',
  async (header) => {
    expect((await ask('/api/v1/anything', header)).status).toBe(426);
  },
);

test.each(['hub/0.5.2', 'hub/0.1.0', 'hub/9.0.0', 'hub/0.6.0-rc.1'])(
  'the update path takes %s, and answers 404 until the call is built',
  async (header) => {
    const response = await ask('/api/v1/update', header, 'POST');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
  },
);

test.each([undefined, 'hub/0.6', 'cli/0.5.2', 'agent/0.5.2'])(
  'the update path still refuses the header %s',
  async (header) => {
    const response = await ask('/api/v1/update', header, 'POST');
    expect(response.status).toBe(426);
    expect(versionUnsupportedSchema.parse(await response.json()).accepted).toEqual({
      from: '*',
      to: '*',
    });
  },
);

test('a path outside the API prefix is a plain 404', async () => {
  const response = await app().request('/elsewhere');
  expect(response.status).toBe(404);
});

test('status answers the Hub credential whose hash the Agent holds with its Node and instance', async () => {
  const response = await ask('/api/v1/status', 'hub/0.5.2');
  expect(response.status).toBe(200);
  expect(agentStatusSchema.parse(await response.json())).toEqual({
    instance,
    node: 'node-a',
    program: 'agent',
    version: '0.5.2',
  });
});

test.each([
  ['missing', undefined],
  ['malformed', 'Bearer hs_hub_short'],
  ['of another scheme', `Basic ${hubCredential}`],
  ['another Hub credential', authorizationHeader(newCredential('hub'))],
  ['the Agent’s own credential', authorizationHeader(pairing.agentCredential)],
  ['a CLI credential', authorizationHeader(newCredential('cli'))],
])(
  'a credential that is %s gets the fixed 401 on status and on update',
  async (_why, authorization) => {
    const calls = [
      ['/api/v1/status', 'hub/0.5.2', 'GET'],
      ['/api/v1/update', 'hub/0.1.0', 'POST'],
      ['/api/v1/anything', 'hub/0.5.2', 'GET'],
    ] as const;
    await Promise.all(
      calls.map(async ([path, header, method]) =>
        expectRefused(await askWith({ authorization, header, method, paired: pairing, path })),
      ),
    );
  },
);

test('an unpaired Agent refuses every call but health', async () => {
  const calls = [
    ['/api/v1/status', 'hub/0.5.2', 'GET'],
    ['/api/v1/update', 'hub/0.9.0', 'POST'],
    ['/api/v1/anything', 'hub/0.5.2', 'GET'],
  ] as const;
  await Promise.all(
    calls.map(async ([path, header, method]) =>
      expectRefused(
        await askWith({
          authorization: authorizationHeader(hubCredential),
          header,
          method,
          paired: undefined,
          path,
        }),
      ),
    ),
  );
  expect((await appWith(ready, undefined).request('/api/v1/health')).status).toBe(200);
});

test('the version check answers 426 before the credential is looked at', async () => {
  const without = { authorization: undefined, paired: pairing } as const;
  expect(
    (await askWith({ ...without, header: undefined, method: 'GET', path: '/api/v1/status' }))
      .status,
  ).toBe(426);
  expect(
    (await askWith({ ...without, header: 'cli/0.5.2', method: 'POST', path: '/api/v1/update' }))
      .status,
  ).toBe(426);
});
