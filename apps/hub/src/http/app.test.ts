import { healthAnswerSchema } from '@handspike/api/health.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import { hubApp } from './app.js';

const ready = () => undefined;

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
    headers: { [versionHeader]: 'cli/0.5.0' },
  });
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test('a path outside the API prefix is a plain 404', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/elsewhere');
  expect(response.status).toBe(404);
});
