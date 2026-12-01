import { Hono } from 'hono';
import { expect, test } from 'vite-plus/test';

import { versionCheck } from './version-middleware.js';
import type { VersionVariables } from './version-middleware.js';
import { hubPolicy, versionHeader, versionUnsupportedSchema } from './version.js';

const app = new Hono<{ Variables: VersionVariables }>();
app.use('*', versionCheck(hubPolicy('0.5.2')));
app.get('/who', (context) => context.json(context.get('sender')));

const ask = (headers?: Record<string, string>) => app.request('/who', { headers });

test('a request without the header is answered 426 with the refusal body', async () => {
  const response = await ask();
  expect(response.status).toBe(426);
  expect(response.headers.get('content-type')).toContain('application/json');
  const body = versionUnsupportedSchema.parse(await response.json());
  expect(body).toMatchObject({
    accepted: { from: '0.3.0', to: '0.5.2' },
    code: 'version_unsupported',
    receiver: 'hub/0.5.2',
    sender: null,
  });
});

test('a malformed header is answered 426 and echoed as the sender', async () => {
  const response = await ask({ [versionHeader]: 'cli/0.6' });
  expect(response.status).toBe(426);
  expect(versionUnsupportedSchema.parse(await response.json()).sender).toBe('cli/0.6');
});

test('a version number too large to compare is answered 426 as malformed', async () => {
  const sent = 'cli/0.0.99999999999999999999';
  const response = await ask({ [versionHeader]: sent });
  expect(response.status).toBe(426);
  const body = versionUnsupportedSchema.parse(await response.json());
  expect(body.sender).toBe(sent);
  expect(body.remedy).toContain('<program>/<version>');
});

test.each(['cli/0.6.0', 'agent/0.2.9'])(
  '%s is outside the window and answered 426',
  async (sent) => {
    const response = await ask({ [versionHeader]: sent });
    expect(response.status).toBe(426);
    expect(versionUnsupportedSchema.parse(await response.json()).sender).toBe(sent);
  },
);

test('a version inside the window passes, and the handler reads the sender', async () => {
  const response = await ask({ [versionHeader]: 'agent/0.4.1' });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ program: 'agent', version: '0.4.1' });
});
