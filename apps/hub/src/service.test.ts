import { issueServingCertificate } from '@handspike/service/hub-identity.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import { defaultListen } from './actions/serve.js';
import { hub } from './application.js';
import { openDatabase } from './database/open.js';
import { hubApp } from './http/app.js';
import { hubService, probeHub, serviceEnvironment } from './service.js';
import { hubTrustAnchor } from './store/trust-anchor.js';

// These Hubs accept no credential, so no report reaches them.
const recordReport = () => {
  throw new Error('No report reaches this Hub.');
};

// The Hub's database, whose store holds the trust anchor the probe verifies the Hub by.
let databasePath = '';
beforeEach(() => {
  databasePath = `${makeScratchDirectory('hub-service')}/hub.db`;
});

const probe = (env: Record<string, string>) =>
  probeHub({
    host: { cwd: '/', env: { HANDSPIKE_HUB_DATABASE: databasePath, ...env } },
    signal: new AbortController().signal,
  });

/**
 * Serves `fetch` as the Hub of `databasePath` does: only TLS, with a serving certificate for
 * `names` that its trust anchor signed.
 */
async function serveTls(
  fetch: (request: Request) => Response | Promise<Response>,
  names: readonly string[] = ['127.0.0.1'],
) {
  const database = openDatabase(databasePath);
  const anchor = await hubTrustAnchor(database, runOpenssl);
  database.close();
  const serving = await issueServingCertificate({
    anchor,
    names,
    run: runOpenssl,
    workFolder: makeScratchDirectory('hub-service-tls'),
  });
  const server = Bun.serve({
    fetch,
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
  });
  onTestFinished(() => server.stop(true));
  return server;
}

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

test('the probe reports a ready Hub as an ok health row, verified by its trust anchor', async () => {
  const server = await serveTls(
    hubApp({
      authenticate: () => undefined,
      readiness: () => undefined,
      recordReport,
      version: '0.5.2',
    }).fetch,
  );
  expect(await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` })).toEqual([
    { name: 'health', value: 'ok, hub 0.5.2' },
  ]);
});

test('the probe verifies a Hub reached at its loopback by the first name it serves as', async () => {
  const server = await serveTls(
    () => Response.json({ program: 'hub', status: 'ok', version: '0.5.2' }),
    ['hub.example.com'],
  );
  expect(
    await probe({
      HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}`,
      HANDSPIKE_HUB_NAMES: 'hub.example.com,hub-b.example.com',
    }),
  ).toEqual([{ name: 'health', value: 'ok, hub 0.5.2' }]);
  const [row] = await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` });
  expect(row?.value).toMatch(/^no answer: /u);
});

test('a Hub that has never served is named so, and nothing is asked', async () => {
  const asked: string[] = [];
  const server = Bun.serve({
    fetch: (request) => {
      asked.push(request.url);
      return Response.json({ program: 'hub', status: 'ok', version: '0.5.2' });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  onTestFinished(() => server.stop(true));
  openDatabase(databasePath).close();
  const [row] = await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` });
  expect(row?.value).toMatch(/^no answer: .*never served/u);
  const [none] = await probe({
    HANDSPIKE_HUB_DATABASE: `${makeScratchDirectory('hub-service-none')}/hub.db`,
    HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}`,
  });
  expect(none?.value).toMatch(/^no answer: /u);
  expect(asked).toEqual([]);
});

test('the probe does not take an Agent at the address for the Hub', async () => {
  const server = await serveTls(() =>
    Response.json({ program: 'agent', status: 'ok', version: '0.5.2' }),
  );
  const [row] = await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` });
  expect(row?.name).toBe('health');
  expect(row?.value).toBe('not the Hub: an agent answered at that address');
});

test('the probe reports an unavailable Hub with its cause', async () => {
  const server = await serveTls(
    hubApp({
      authenticate: () => undefined,
      readiness: () => 'The database is behind.',
      recordReport,
      version: '0.5.2',
    }).fetch,
  );
  expect(await probe({ HANDSPIKE_HUB_LISTEN: `127.0.0.1:${server.port}` })).toEqual([
    { name: 'health', value: 'unavailable, hub 0.5.2: The database is behind.' },
  ]);
});

test('the probe reports a Hub that does not answer', async () => {
  const server = await serveTls(() => new Response());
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
