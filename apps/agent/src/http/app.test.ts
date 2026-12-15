import { authorizationHeader, newCredential } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { apiPrefix, healthPath } from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import { agentApp } from './app.js';
import type { Readiness } from './app.js';

// The Agent's listener serves health and nothing else (ADR-0054).

const ready: Readiness = () => undefined;

const app = (readiness: Readiness = ready) => agentApp({ readiness, version: '0.5.2' });

test('health answers 200 as the Agent when it is ready, without the version header', async () => {
  const response = await app().request(healthPath);
  expect(response.status).toBe(200);
  expect(healthAnswerSchema.parse(await response.json())).toEqual({
    program: 'agent',
    status: 'ok',
    version: '0.5.2',
  });
});

test('health answers 503 with the cause when the log is not ready', async () => {
  const response = await app(() => 'The state-shift log is at migration 0.').request(healthPath);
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
  expect((await each.request(healthPath)).status).toBe(503);
  cause = undefined;
  expect((await each.request(healthPath)).status).toBe(200);
});

// What a caller of a path the listener once served might send: a Hub's header and credential, a
// header of another program, or nothing.
const callers = [
  {},
  { Authorization: authorizationHeader(newCredential('hub')), [versionHeader]: 'hub/0.5.2' },
  { Authorization: authorizationHeader(newCredential('hub')), [versionHeader]: 'hub/0.1.0' },
  { [versionHeader]: 'cli/0.5.2' },
];

test.each([
  ['GET', `${apiPrefix}/status`],
  ['POST', `${apiPrefix}/update`],
  ['POST', `${apiPrefix}/runs`],
  ['POST', `${apiPrefix}/runs/withdraw`],
  ['POST', `${apiPrefix}/inventory`],
  ['GET', `${apiPrefix}/anything`],
  ['POST', healthPath],
])(
  'a %s of %s answers 404 not_found, with no version check and no credential check',
  async (method, path) => {
    const answers = await Promise.all(
      callers.map(async (headers) => app().request(path, { headers, method })),
    );
    for (const response of answers) {
      expect(response.status).toBe(404);
      // oxlint-disable-next-line eslint/no-await-in-loop -- each body after its status.
      expect(await response.json()).toEqual({ code: 'not_found' });
    }
  },
);

test('a path outside the API prefix is a plain 404', async () => {
  const response = await app().request('/elsewhere');
  expect(response.status).toBe(404);
});
