import { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';

import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import {
  logIdentitySchema,
  newRunIdentity,
  nodeIdentitySchema,
  runIdentitySchema,
} from '@handspike/api/identity.js';
import {
  applyPath,
  connectionPath,
  pairingAnchorPath,
  pairingRequestPath,
  pairingRequestsPath,
} from '@handspike/api/paths.js';
import { entryDigest } from '@handspike/api/report.js';
import { applyAnswerSchema } from '@handspike/api/requests.js';
import { versionHeader } from '@handspike/api/version.js';
import { connectAgent } from '@handspike/service/agent-connection.js';
import type { AgentHandlers } from '@handspike/service/agent-connection.js';
import { makeTrustAnchor } from '@handspike/service/hub-identity.js';
import { NoStateFolderError } from '@handspike/service/state-folder.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import { beforeEach, expect, onTestFinished, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { agentConnections } from '../database/agent-connections.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { pairForTest } from '../database/pairing-fixture.js';
import type { TestPairing } from '../database/pairing-fixture.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import { hubStore, trustAnchorEntry } from '../store/store.js';
import { defaultDatabasePath } from './serve.js';

let home = '';

// A run of the Hub whose openssl is the real one of this machine, which makes its trust anchor and
// serving certificates.
const serveMock = (fields: Partial<MockFields>) =>
  mockProcess({
    ...fields,
    programs: { openssl: async (call) => runOpenssl(call.args, call.input) },
  });

// The certificate of the trust anchor the Hub at `databasePath` keeps in its store.
function anchorOf(databasePath: string): string {
  const opened = openDatabase(databasePath);
  try {
    const kept = hubStore(opened).get(trustAnchorEntry);
    if (kept === undefined) {
      throw new Error('The Hub keeps no trust anchor.');
    }
    return (JSON.parse(kept) as { certificate: string }).certificate;
  } finally {
    opened.close();
  }
}

// Calls the Hub at `databasePath` over TLS, accepting only a certificate its own anchor signed.
const hubFetch = (databasePath: string, url: string, init: RequestInit = {}) =>
  fetch(url, { ...init, tls: { ca: anchorOf(databasePath) } });

beforeEach(() => {
  home = makeScratchDirectory('hub-serve');
});

// The Node's Agent on a real Agent connection to the Hub serving `databasePath` at `port`, verified
// by the Hub's anchor, answering each call as `serve` does. `opened` resolves once its connection is
// open for calls.
function agentOn(
  databasePath: string,
  port: string | number | undefined,
  pairing: Pick<TestPairing, 'agentCredential' | 'hubCredentialSha256'>,
  serve: AgentHandlers['serve'],
) {
  const opened = Promise.withResolvers<void>();
  const peer = verifiedHub(`https://127.0.0.1:${String(port)}`, anchorOf(databasePath));
  const client = connectAgent(peer, pairing.agentCredential, Package.version, {
    hubCredentialHash: pairing.hubCredentialSha256,
    onOpenForCalls: () => opened.resolve(),
    serve,
  });
  onTestFinished(client.stop);
  return { opened: opened.promise, stop: client.stop };
}

// The first startup on a busy CI worker can outlast the default polling window.
async function waitForListening(mock: ReturnType<typeof mockProcess>) {
  await expect.poll(() => mock.stderr.text, { timeout: 4000 }).toContain('Listening on 127.0.0.1:');
}

test('the default database is under XDG_STATE_HOME when it is set', () => {
  expect(defaultDatabasePath({ HOME: '/home/user', XDG_STATE_HOME: '/state' })).toBe(
    '/state/handspike-hub/hub.db',
  );
});

test('the default database is hub.db in the Hub state folder', () => {
  expect(defaultDatabasePath({ HOME: '/home/user' })).toBe(
    '/home/user/.local/state/handspike-hub/hub.db',
  );
});

test('with neither variable usable, the default database fails naming both and --database', () => {
  expect(() => defaultDatabasePath({})).toThrow(NoStateFolderError);
  expect(() => defaultDatabasePath({ HOME: 'home', XDG_STATE_HOME: '' })).toThrow(
    /XDG_STATE_HOME and HOME.*pass --database/,
  );
});

test('serve with neither XDG_STATE_HOME nor HOME fails with the sentence naming both', async () => {
  const mock = serveMock({ argv: ['serve', '--listen', '127.0.0.1:0'], env: {} });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('XDG_STATE_HOME and HOME');
});

test('serve puts the database under HOME, listens, and stops when told to', async () => {
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0'],
    env: { HOME: home },
  });
  const running = hub.run({ process: mock });
  const database = join(home, '.local', 'state', 'handspike-hub', 'hub.db');
  let code;
  try {
    await waitForListening(mock);
    expect(existsSync(database)).toBe(true);

    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    const health = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/health`);
    expect(health.status).toBe(200);
    expect((await hubFetch(database, `https://127.0.0.1:${port}/api/v1/other`)).status).toBe(426);
  } finally {
    mock.signals.raise('SIGTERM');
    code = await running;
  }
  expect(code).toBe(143);
});

test('serve makes its default folder its own alone, even when service install made it first', async () => {
  const folder = join(home, '.local', 'state', 'handspike-hub');
  mkdirSync(folder, { mode: 0o755, recursive: true });
  const mock = serveMock({ argv: ['serve', '--listen', '127.0.0.1:0'], env: { HOME: home } });
  const running = hub.run({ process: mock });
  await waitForListening(mock);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve takes the database and the address from the environment', async () => {
  const database = join(home, 'chosen.db');
  const mock = serveMock({
    argv: ['serve'],
    env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_LISTEN: '127.0.0.1:0' },
  });
  const running = hub.run({ process: mock });
  await waitForListening(mock);
  expect(existsSync(database)).toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
});

// Runs serve from `home` as the working folder until it listens, then stops it.
async function serveFromHome(argv: string[], env: Record<string, string>): Promise<string> {
  const mock = serveMock({
    argv: [...argv, '--listen', '127.0.0.1:0'],
    cwd: home,
    env: { HOME: join(home, 'home'), ...env },
  });
  const running = hub.run({ process: mock });
  await waitForListening(mock);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  return mock.stderr.text;
}

test('serve resolves a relative database against the working folder', async () => {
  expect(await serveFromHome(['serve', '--database', 'flag/hub.db'], {})).toContain(
    `database ${join(home, 'flag', 'hub.db')}.`,
  );
  expect(await serveFromHome(['serve'], { HANDSPIKE_HUB_DATABASE: 'variable/hub.db' })).toContain(
    `database ${join(home, 'variable', 'hub.db')}.`,
  );
  expect(existsSync(join(home, 'flag', 'hub.db'))).toBe(true);
  expect(existsSync(join(home, 'variable', 'hub.db'))).toBe(true);
});

test('serve stops with a half-sent request open, and closes the database', async () => {
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  await waitForListening(mock);
  const port = Number(/Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1]);
  const socket = connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('GET /api/v1/health HTTP/1.1\r\nHost: node-a\r\n');
  await Bun.sleep(50);

  const started = Date.now();
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  expect(Date.now() - started).toBeLessThan(1000);
  socket.destroy();
  // A write-ahead-log database leaves it only while no other connection is open.
  const after = new Database(database, { strict: true });
  try {
    expect(after.query('PRAGMA journal_mode = DELETE').get()).toEqual({ journal_mode: 'delete' });
  } finally {
    after.close();
  }
});

test('serve accepts a paired credential, and refuses it once revoked, without a restart', async () => {
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];

    const operator = openDatabase(database);
    const nodeA = nodeIdentitySchema.parse('node-a');
    try {
      const { cliCredential } = pairForTest(operator, nodeA, new Date().toISOString());
      const status = () =>
        hubFetch(database, `https://127.0.0.1:${port}/api/v1/status`, {
          headers: {
            Authorization: authorizationHeader(cliCredential),
            [versionHeader]: `cli/${Package.version}`,
          },
        });
      const accepted = await status();
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toMatchObject({ caller: { kind: 'cli', node: 'node-a' } });

      nodeCredentials(operator).revoke(nodeA, new Date().toISOString());
      const refused = await status();
      expect(refused.status).toBe(401);
      expect(mock.stderr.text).not.toContain(cliCredential);
    } finally {
      operator.close();
    }
    mock.signals.raise('SIGTERM');
    stopped = true;
    expect(await running).toBe(143);
  } finally {
    // Stops the Hub and waits for it even when startup or an assertion above failed.
    if (!stopped) {
      mock.signals.raise('SIGTERM');
      await running;
    }
  }
});

test('serve answers the CLI’s requests: without --fleet, plan says there is no Fleet configuration and state answers', async () => {
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    const operator = openDatabase(database);
    const { cliCredential } = pairForTest(
      operator,
      nodeIdentitySchema.parse('node-a'),
      new Date().toISOString(),
    );
    operator.close();
    const headers = {
      Authorization: authorizationHeader(cliCredential),
      [versionHeader]: `cli/${Package.version}`,
    };
    const plan = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/plan`, {
      body: '{}',
      headers,
      method: 'POST',
    });
    expect(plan.status).toBe(503);
    expect(await plan.json()).toEqual({ code: 'no_fleet_configuration' });
    const state = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/state`, { headers });
    expect(state.status).toBe(200);
    expect(await state.json()).toMatchObject({ lastReport: null, node: 'node-a' });
    mock.signals.raise('SIGTERM');
    stopped = true;
    expect(await running).toBe(143);
  } finally {
    if (!stopped) {
      mock.signals.raise('SIGTERM');
      await running;
    }
  }
});

test('serve records an Agent’s report in its database', async () => {
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];

    const operator = openDatabase(database);
    const nodeA = nodeIdentitySchema.parse('node-a');
    try {
      const { agentCredential } = pairForTest(operator, nodeA, new Date().toISOString());
      const entry = {
        kind: 'observed',
        occurredAt: new Date().toISOString(),
        payload: { provider: 'git', status: 'absent' },
        sequence: 1,
      } as const;
      const response = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/report`, {
        body: JSON.stringify({
          completedAttempts: [],
          entries: [{ ...entry, digest: entryDigest(undefined, entry) }],
          formulas: [],
          instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
          intervalSeconds: 900,
          log: {
            createdAt: entry.occurredAt,
            identity: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
            origin: { kind: 'first-start' },
          },
          versions: { agent: Package.version },
        }),
        headers: {
          Authorization: authorizationHeader(agentCredential),
          'Content-Type': 'application/json',
          [versionHeader]: `agent/${Package.version}`,
        },
        method: 'POST',
      });
      expect(response.status).toBe(200);
      expect(nodeStateStore(operator).get(nodeA)?.state).toEqual({ git: entry.payload });
    } finally {
      operator.close();
    }
    mock.signals.raise('SIGTERM');
    stopped = true;
    expect(await running).toBe(143);
  } finally {
    if (!stopped) {
      mock.signals.raise('SIGTERM');
      await running;
    }
  }
});

test('serve holds a run whose push recorded no outcome as unanswered', async () => {
  const database = join(home, 'hub.db');
  const before = openDatabase(database);
  const nodeA = nodeIdentitySchema.parse('node-a');
  const log = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
  const run = newRunIdentity();
  const at = new Date().toISOString();
  try {
    pairForTest(before, nodeA, at, 'http://node-a.example.com:7421');
    before.run(
      `INSERT INTO node_log (node, log, created_at, origin, heard_at, heard)
       VALUES ('node-a', ?, ?, '{"kind":"first-start"}', ?, 1)`,
      [log, at, at],
    );
    runStore(before).recordPending(
      nodeA,
      run,
      log,
      [
        {
          attended: false,
          barrier: false,
          formula: 'brew.formula',
          formulaVersion: 1,
          id: 'brew:a',
          inputs: null,
          requires: [],
        },
      ],
      at,
    );
  } finally {
    before.close();
  }
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let code: number | undefined;
  try {
    await waitForListening(mock);
  } finally {
    // The Hub stops, and the test waits for it, whether or not it became ready.
    mock.signals.raise('SIGTERM');
    code = await running;
  }
  expect(code).toBe(143);
  const after = openDatabase(database);
  try {
    expect(runStore(after).get(run)?.outcome).toBe('unanswered');
  } finally {
    after.close();
  }
});

test('serve takes --fleet and HANDSPIKE_HUB_FLEET, a relative one from the working folder', async () => {
  mkdirSync(join(home, 'checkout', 'fleet', 'hosts'), { recursive: true });
  expect(await serveFromHome(['serve', '--fleet', 'checkout'], {})).toContain(
    `Fleet configuration ${join(home, 'checkout')}.`,
  );
  expect(await serveFromHome(['serve'], { HANDSPIKE_HUB_FLEET: 'checkout' })).toContain(
    `Fleet configuration ${join(home, 'checkout')}.`,
  );
  expect(await serveFromHome(['serve'], {})).not.toContain('Fleet configuration');
});

test('serve fails at start for a --fleet folder with no fleet/hosts, and opens no database', async () => {
  mkdirSync(join(home, 'empty'));
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--fleet', 'empty', '--database', 'hub.db'],
    cwd: home,
    env: { HOME: home },
  });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain(
    `${join(home, 'empty')} is not a Fleet configuration checkout`,
  );
  expect(mock.stderr.text).toContain('fleet/hosts');
  expect(existsSync(join(home, 'hub.db'))).toBe(false);
});

test('serve fails at start for a --fleet folder whose fleet/hosts is a plain file', async () => {
  mkdirSync(join(home, 'plain', 'fleet'), { recursive: true });
  writeFileSync(join(home, 'plain', 'fleet', 'hosts'), 'not a folder\n');
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--fleet', 'plain', '--database', 'hub.db'],
    cwd: home,
    env: { HOME: home },
  });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('is not a Fleet configuration checkout');
  expect(existsSync(join(home, 'hub.db'))).toBe(false);
});

test('serve with --fleet answers an Agent’s report with the capture scope its checkout declares', async () => {
  mkdirSync(join(home, 'checkout', 'fleet', 'hosts'), { recursive: true });
  writeFileSync(
    join(home, 'checkout', 'fleet', 'hosts', 'node-a.yaml'),
    'name: node-a\nos: debian\n',
  );
  mkdirSync(join(home, 'checkout', 'layers', 'base', 'files'), { recursive: true });
  writeFileSync(join(home, 'checkout', 'layers', 'base', 'files', '.zshrc'), 'export A=1\n');
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: [
      'serve',
      '--listen',
      '127.0.0.1:0',
      '--database',
      database,
      '--fleet',
      join(home, 'checkout'),
    ],
    env: {},
  });
  const running = hub.run({ process: mock });
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    const operator = openDatabase(database);
    let agentCredential = '';
    try {
      agentCredential = pairForTest(
        operator,
        nodeIdentitySchema.parse('node-a'),
        new Date().toISOString(),
      ).agentCredential;
    } finally {
      operator.close();
    }
    const response = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/report`, {
      body: JSON.stringify({
        completedAttempts: [],
        entries: [],
        formulas: [],
        instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
        intervalSeconds: 900,
        log: {
          createdAt: new Date().toISOString(),
          identity: '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d',
          origin: { kind: 'first-start' },
        },
        versions: { agent: Package.version },
      }),
      headers: {
        Authorization: authorizationHeader(agentCredential),
        'Content-Type': 'application/json',
        [versionHeader]: `agent/${Package.version}`,
      },
      method: 'POST',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      captureScope: { files: ['~/.zshrc'], workspaceRoot: '~/workspaces' },
    });
  } finally {
    mock.signals.raise('SIGTERM');
    await running;
  }
});

test('serve with --fleet pushes to a Node that is behind when its report arrives', async () => {
  const checkout = nodeACheckout({ '.zshrc': 'export A=1\n' });
  const database = join(home, 'hub.db');
  const nodeA = nodeIdentitySchema.parse('node-a');
  // The Node's report, built over a database of its own, as its Agent would send it.
  const elsewhere = openDatabase(join(home, 'elsewhere.db'));
  const reporter = nodeReporter(elsewhere, nodeA);
  const { sent } = reporter.report({ version: Package.version });
  elsewhere.close();
  const pushed: string[] = [];
  // The Agent accepts each run call over its connection.
  const accepting: AgentHandlers['serve'] = async ({ body, name }) => {
    const { run } = body as { run: string };
    if (name === 'run') {
      pushed.push(run);
    }
    return {
      body: {
        entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
        outcome: 'accepted',
        run,
      },
      status: 202,
    };
  };
  const operator = openDatabase(database);
  let pairing: TestPairing;
  try {
    pairing = pairForTest(operator, nodeA, new Date().toISOString());
    behindStore(operator).mark(
      nodeA,
      'unreached',
      'The Agent did not answer.',
      undefined,
      '2020-01-01T00:00:00.000Z',
    );
  } finally {
    operator.close();
  }
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database, '--fleet', checkout],
    env: {},
  });
  const running = hub.run({ process: mock });
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    await agentOn(database, port, pairing, accepting).opened;
    const response = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/report`, {
      body: JSON.stringify(sent),
      headers: {
        Authorization: authorizationHeader(pairing.agentCredential),
        'Content-Type': 'application/json',
        [versionHeader]: `agent/${Package.version}`,
      },
      method: 'POST',
    });
    expect(response.status).toBe(200);
    await expect.poll(() => pushed.length, { timeout: 5000 }).toBe(1);
  } finally {
    mock.signals.raise('SIGTERM');
    await running;
  }
});

test('serve stopped while a CLI apply waits on the Agent still answers it when the Agent answers within the stop bound', async () => {
  const checkout = writeCheckout({
    'fleet/hosts/node-a.yaml': 'name: node-a\nos: debian\ngrants: [apply]\n',
    'layers/base/files/.zshrc': 'export A=1\n',
  });
  const database = join(home, 'hub.db');
  const nodeA = nodeIdentitySchema.parse('node-a');
  const gate = Promise.withResolvers<void>();
  const pushed: string[] = [];
  // Made once the database is open; the Agent answers no push before then.
  let reporter: ReturnType<typeof nodeReporter> | undefined;
  const accepting: AgentHandlers['serve'] = async ({ body, name }) => {
    const { run } = body as { run: string };
    if (name === 'run') {
      pushed.push(run);
    }
    await gate.promise;
    return {
      body: {
        entry: { digest: 'c'.repeat(64), log: reporter?.log, sequence: 1000 },
        outcome: 'accepted',
        run,
      },
      status: 202,
    };
  };
  const operator = openDatabase(database);
  let pairing: TestPairing;
  try {
    pairing = pairForTest(operator, nodeA, new Date().toISOString());
    reporter = nodeReporter(operator, nodeA, () => new Date().toISOString());
    reporter.report({ version: Package.version });
  } finally {
    operator.close();
  }
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database, '--fleet', checkout],
    env: {},
  });
  const running = hub.run({ process: mock });
  try {
    await waitForListening(mock);
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    await agentOn(database, port, pairing, accepting).opened;
    const applying = hubFetch(database, `https://127.0.0.1:${port}${applyPath}`, {
      body: '{}',
      headers: {
        Authorization: authorizationHeader(pairing.cliCredential),
        'Content-Type': 'application/json',
        [versionHeader]: `cli/${Package.version}`,
      },
      method: 'POST',
    });
    await expect.poll(() => pushed.length, { timeout: 5000 }).toBe(1);

    mock.signals.raise('SIGTERM');
    await Bun.sleep(20);
    gate.resolve();

    const response = await applying;
    expect(response.status).toBe(200);
    const answer = applyAnswerSchema.parse(await response.json());
    expect(answer).toMatchObject({ node: 'node-a', outcome: 'pushed', run: pushed[0] });
    expect(await running).toBe(143);
    const after = openDatabase(database);
    try {
      expect(runStore(after).get(runIdentitySchema.parse(pushed[0]))?.outcome).toBe('accepted');
    } finally {
      after.close();
    }
  } finally {
    gate.resolve();
    mock.signals.raise('SIGTERM');
    await running;
  }
});

// Starts serve on `database` with `argv` after the listen address, and answers its port and a stop.
async function startServe(database: string, argv: string[] = []) {
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database, ...argv],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  const stop = async () => {
    if (!stopped) {
      stopped = true;
      mock.signals.raise('SIGTERM');
      return running;
    }
    return undefined;
  };
  onTestFinished(async () => {
    await stop();
  });
  await waitForListening(mock);
  const port = Number(/Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1]);
  return { mock, port, stop };
}

test('serve on a wildcard address with no --name fails, saying to give --name, and opens no database', async () => {
  const database = join(home, 'hub.db');
  const mock = serveMock({
    argv: ['serve', '--listen', '0.0.0.0:0', '--database', database],
    env: {},
  });
  expect(await hub.run({ process: mock })).toBe(64);
  expect(mock.stderr.text).toContain('--name');
  expect(existsSync(database)).toBe(false);
});

test('serve refuses a --name that is not a DNS name in lower case or an IP address', async () => {
  const mock = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--name', 'Hub_A', '--database', join(home, 'x.db')],
    env: {},
  });
  expect(await hub.run({ process: mock })).toBe(2);
  expect(mock.stderr.text).toContain('DNS name in lower case');
});

// The names the certificate a listener on `port` presents carries, read from a real handshake.
async function presentedNames(port: number): Promise<string> {
  const seen = Promise.withResolvers<string>();
  const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
    seen.resolve(socket.getPeerCertificate().subjectaltname ?? '');
    socket.destroy();
  });
  socket.on('error', (error) => seen.reject(error));
  return seen.promise;
}

test('serve serves only TLS, with a certificate its anchor signed for the names it is given', async () => {
  const database = join(home, 'hub.db');
  const { port } = await startServe(database, ['--name', 'hub.example.com', '--name', '127.0.0.1']);
  expect(await presentedNames(port)).toBe('DNS:hub.example.com, IP Address:127.0.0.1');
  const health = await hubFetch(database, `https://127.0.0.1:${port}/api/v1/health`);
  expect(health.status).toBe(200);
  await expect(fetch(`http://127.0.0.1:${port}/api/v1/health`)).rejects.toThrow();
  // A caller that holds another anchor refuses the Hub.
  const other = await makeTrustAnchor(runOpenssl);
  await expect(
    fetch(`https://127.0.0.1:${port}/api/v1/health`, { tls: { ca: other.certificate } }),
  ).rejects.toThrow();
});

test('serve names the listen host in its certificate when no --name is given', async () => {
  const { port } = await startServe(join(home, 'hub.db'));
  expect(await presentedNames(port)).toBe('IP Address:127.0.0.1');
});

test('serve keeps its trust anchor across restarts', async () => {
  const database = join(home, 'hub.db');
  const first = await startServe(database);
  const anchor = anchorOf(database);
  await first.stop();
  const second = await startServe(database);
  expect(anchorOf(database)).toBe(anchor);
  expect((await hubFetch(database, `https://127.0.0.1:${second.port}/api/v1/health`)).status).toBe(
    200,
  );
});

const agentHeaders = {
  'Content-Type': 'application/json',
  [versionHeader]: `agent/${Package.version}`,
};

test('serve takes a pairing request with no credential and answers its read', async () => {
  const database = join(home, 'hub.db');
  const { port } = await startServe(database);
  const origin = `https://127.0.0.1:${port}`;
  const anchor = await hubFetch(database, `${origin}${pairingAnchorPath}`, {
    headers: agentHeaders,
  });
  expect(await anchor.json()).toEqual({ anchor: anchorOf(database) });
  const request = {
    agent_credential_sha256: credentialHash(newCredential('agent')),
    cli_credential_sha256: credentialHash(newCredential('cli')),
    node: 'node-a',
    signature: 'e'.repeat(64),
  };
  const posted = await hubFetch(database, `${origin}${pairingRequestsPath}`, {
    body: JSON.stringify(request),
    headers: agentHeaders,
    method: 'POST',
  });
  expect(posted.status).toBe(200);
  expect(await posted.json()).toMatchObject({ state: 'pending' });
  const read = await hubFetch(database, `${origin}${pairingRequestPath(request.signature)}`, {
    headers: agentHeaders,
  });
  expect(await read.json()).toMatchObject({ state: 'pending' });
});

// The Hub's record of its Agent connections, read in a connection of the test's own.
function connectionRows(database: string) {
  const opened = openDatabase(database);
  try {
    return opened
      .query<{ node: string; ready: number; closed: number }, []>(
        `SELECT node, ready_at IS NOT NULL AS ready, closed_at IS NOT NULL AS closed
         FROM agent_connection ORDER BY opened`,
      )
      .all();
  } finally {
    opened.close();
  }
}

test('serve opens the Agent connection for an Agent credential, probes it, and records it ready, then closed', async () => {
  const database = join(home, 'hub.db');
  const before = openDatabase(database);
  const nodeA = nodeIdentitySchema.parse('node-a');
  let set: TestPairing;
  try {
    set = pairForTest(before, nodeA, new Date().toISOString());
    // A connection a Hub that stopped without closing it left recorded as open.
    agentConnections(before).opened(crypto.randomUUID(), nodeA, new Date().toISOString());
  } finally {
    before.close();
  }
  const { port, stop } = await startServe(database);
  expect(connectionRows(database)).toEqual([{ closed: 1, node: 'node-a', ready: 0 }]);

  const socket = new WebSocket(`wss://127.0.0.1:${port}${connectionPath}`, {
    headers: {
      Authorization: authorizationHeader(set.agentCredential),
      [versionHeader]: `agent/${Package.version}`,
    },
    tls: { ca: anchorOf(database) },
  });
  socket.addEventListener('message', (event) => {
    const text = String(event.data);
    if (text.startsWith('probe ')) {
      socket.send(`reply ${text.slice(6)}`);
    }
  });
  onTestFinished(() => socket.close());
  await expect
    .poll(() => connectionRows(database), { timeout: 4000 })
    .toEqual([
      { closed: 1, node: 'node-a', ready: 0 },
      { closed: 0, node: 'node-a', ready: 1 },
    ]);
  expect(await stop()).toBe(143);
  expect(connectionRows(database).map((row) => row.closed)).toEqual([1, 1]);
});

test('serve refuses the Agent connection to a CLI credential and to one it does not hold', async () => {
  const database = join(home, 'hub.db');
  const before = openDatabase(database);
  let set: TestPairing;
  try {
    set = pairForTest(before, nodeIdentitySchema.parse('node-a'), new Date().toISOString());
  } finally {
    before.close();
  }
  const { port } = await startServe(database);
  const attempt = async (credential: string, program: string) => {
    const socket = new WebSocket(`wss://127.0.0.1:${port}${connectionPath}`, {
      headers: {
        Authorization: authorizationHeader(credential),
        [versionHeader]: `${program}/${Package.version}`,
      },
      tls: { ca: anchorOf(database) },
    });
    const outcome = Promise.withResolvers<string>();
    socket.addEventListener('open', () => outcome.resolve('open'));
    socket.addEventListener('error', () => outcome.resolve('refused'));
    const answer = await outcome.promise;
    socket.close();
    return answer;
  };
  expect(await attempt(set.cliCredential, 'cli')).toBe('refused');
  expect(await attempt(newCredential('agent'), 'agent')).toBe('refused');
  expect(connectionRows(database)).toEqual([]);
});

// A request to the local socket of the Hub serving `database`, naming `version` as the Hub's.
const toSocket = (database: string, path: string, version = Package.version) =>
  fetch(`http://localhost${path}`, {
    headers: { [versionHeader]: `hub/${version}` },
    method: 'POST',
    unix: join(home, 'serve', 'hub.sock'),
  });

test('serve makes the serve folder beside its database its own alone, listens on its socket, and removes the socket when it stops', async () => {
  const database = join(home, 'hub.db');
  const folder = join(home, 'serve');
  mkdirSync(folder, { mode: 0o755 });
  const { stop } = await startServe(database);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  expect(statSync(join(folder, 'hub.sock')).isSocket()).toBe(true);
  const answer = await toSocket(database, '/nowhere');
  expect(answer.status).toBe(404);
  expect(await stop()).toBe(143);
  expect(existsSync(join(folder, 'hub.sock'))).toBe(false);
});

test('a second serve on the same database fails, naming the lock, and the first keeps serving', async () => {
  const database = join(home, 'hub.db');
  await startServe(database);
  const second = serveMock({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  expect(await hub.run({ process: second })).toBe(75);
  expect(second.stderr.text).toContain(join(home, 'serve', 'serve.lock'));
  expect(second.stderr.text).toContain('Another Hub serves this database');
  expect((await toSocket(database, '/nowhere')).status).toBe(404);
});

test('serve replaces a socket file a Hub that died left behind', async () => {
  const database = join(home, 'hub.db');
  mkdirSync(join(home, 'serve'), { mode: 0o700 });
  writeFileSync(join(home, 'serve', 'hub.sock'), '');
  await startServe(database);
  expect((await toSocket(database, '/nowhere')).status).toBe(404);
});

test('the socket refuses a command of another version, saying to restart the Hub’s service', async () => {
  const database = join(home, 'hub.db');
  await startServe(database);
  const answer = await toSocket(database, '/nowhere', '0.0.1');
  expect(answer.status).toBe(426);
  const body = (await answer.json()) as { code: string; remedy: string };
  expect(body.code).toBe('version_unsupported');
  expect(body.remedy).toContain('restart');
});

test('serve does the work of node apply, node update, and node inventory --refresh handed to it on its socket', async () => {
  const database = join(home, 'hub.db');
  await startServe(database);
  const command = async (...argv: string[]) => {
    const mock = mockProcess({ argv: [...argv, '--database', database], env: {} });
    return { code: await hub.run({ process: mock }), stderr: mock.stderr.text };
  };
  // Started without --fleet, the serving Hub makes no plan.
  const applied = await command('node', 'apply', 'node-a', '--yes');
  expect(applied.code).toBe(78);
  expect(applied.stderr).toContain('--fleet');
  // node-a is not paired: the update runner starts no step, and the refresh asks no Agent.
  const updated = await command('node', 'update', 'node-a');
  expect(updated.code).toBe(75);
  expect(updated.stderr).toContain('node-a is not paired');
  const refreshed = await command('node', 'inventory', 'node-a', '--refresh');
  expect(refreshed.code).toBe(69);
  expect(refreshed.stderr).toContain('Pair node-a before requesting an inventory.');
});
