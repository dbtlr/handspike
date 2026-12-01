import { healthAnswerSchema } from '@handspike/api/health.js';
import { newInstanceIdentity } from '@handspike/api/identity.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import { agentApp } from './app.js';
import type { Readiness } from './app.js';

const ready: Readiness = () => undefined;

const app = (readiness: Readiness = ready) =>
  agentApp({ instance: newInstanceIdentity(), readiness, version: '0.5.2' });

const ask = (path: string, header?: string, method = 'GET') =>
  app().request(path, {
    headers: header === undefined ? {} : { [versionHeader]: header },
    method,
  });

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
