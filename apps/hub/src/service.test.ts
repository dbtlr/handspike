import { mockProcess } from '@loomcli/testing';
import { expect, test } from 'vite-plus/test';

import { defaultListen } from './actions/serve.js';
import { hub } from './application.js';
import { hubApp } from './http/app.js';
import { hubService, probeHub, serviceEnvironment } from './service.js';

// These Hubs accept no credential, so no report reaches them.
const recordReport = () => {
  throw new Error('No report reaches this Hub.');
};

const probe = (env: Record<string, string>) =>
  probeHub({ host: { env } as never, signal: new AbortController().signal });

test('the unit runs serve, keeps its console output in a file, and listens on loopback by default', () => {
  expect(hubService.run).toEqual(['serve']);
  expect(hubService.label).toBe('dev.handspike.hub');
  expect(hubService.output).toBe('.local/state/handspike-hub/hub.log');
  expect(defaultListen).toBe('127.0.0.1:7420');
});

test('the unit passes the Hub variables the installing host sets', () => {
  expect(
    serviceEnvironment({
      cwd: '/work',
      env: {
        HANDSPIKE_HUB_LISTEN: '0.0.0.0:7420',
        HOME: '/home/user',
        PATH: '/bin',
        XDG_STATE_HOME: '',
      },
    }),
  ).toEqual({ HANDSPIKE_HUB_LISTEN: '0.0.0.0:7420', HOME: '/home/user' });
  expect(serviceEnvironment({ cwd: '/work', env: {} })).toEqual({});
});

test('the unit carries a relative database as an absolute path from the installing folder', () => {
  expect(
    serviceEnvironment({ cwd: '/work', env: { HANDSPIKE_HUB_DATABASE: 'data/hub.db' } }),
  ).toEqual({ HANDSPIKE_HUB_DATABASE: '/work/data/hub.db' });
  expect(
    serviceEnvironment({ cwd: '/work', env: { HANDSPIKE_HUB_DATABASE: '/srv/hub.db' } }),
  ).toEqual({ HANDSPIKE_HUB_DATABASE: '/srv/hub.db' });
});

test('the unit carries a relative Fleet checkout as an absolute path from the installing folder', () => {
  expect(
    serviceEnvironment({ cwd: '/work', env: { HANDSPIKE_HUB_FLEET: 'fleet-checkout' } }),
  ).toEqual({ HANDSPIKE_HUB_FLEET: '/work/fleet-checkout' });
  expect(serviceEnvironment({ cwd: '/work', env: { HANDSPIKE_HUB_FLEET: '/srv/fleet' } })).toEqual({
    HANDSPIKE_HUB_FLEET: '/srv/fleet',
  });
});

test('the probe reports a ready Hub as an ok health row', async () => {
  const server = Bun.serve({
    fetch: hubApp({
      authenticate: () => undefined,
      readiness: () => undefined,
      recordReport,
      version: '0.5.2',
    }).fetch,
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    expect(await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` })).toEqual([
      { name: 'health', value: 'ok, hub 0.5.2' },
    ]);
  } finally {
    await server.stop();
  }
});

test('the probe does not take an Agent at the address for the Hub', async () => {
  const server = Bun.serve({
    fetch: () => Response.json({ program: 'agent', status: 'ok', version: '0.5.2' }),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const [row] = await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` });
    expect(row?.name).toBe('health');
    expect(row?.value).toBe('not the Hub: an agent answered at that address');
  } finally {
    await server.stop();
  }
});

test('the probe reports an unavailable Hub with its cause', async () => {
  const server = Bun.serve({
    fetch: hubApp({
      authenticate: () => undefined,
      readiness: () => 'The database is behind.',
      recordReport,
      version: '0.5.2',
    }).fetch,
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    expect(await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` })).toEqual([
      { name: 'health', value: 'unavailable, hub 0.5.2: The database is behind.' },
    ]);
  } finally {
    await server.stop();
  }
});

test('the probe reports a Hub that does not answer', async () => {
  const server = Bun.serve({ fetch: () => new Response(), hostname: '127.0.0.1', port: 0 });
  const port = server.port;
  await server.stop(true);
  const [row] = await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${port}` });
  expect(row?.name).toBe('health');
  expect(row?.value).toMatch(/^no answer: /);
});

test('the application carries the service group, running serve', async () => {
  const mock = mockProcess({ argv: ['service', '--help'] });
  expect(await hub.run({ process: mock })).toBe(0);
  expect(mock.stdout.text).toContain('install');
  expect(mock.stdout.text).toContain('status');
});
