import { Database } from 'bun:sqlite';
import { once } from 'node:events';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';

import { authorizationHeader } from '@handspike/api/credential.js';
import {
  logIdentitySchema,
  newRunIdentity,
  nodeIdentitySchema,
  runIdentitySchema,
} from '@handspike/api/identity.js';
import { applyPath } from '@handspike/api/paths.js';
import { entryDigest } from '@handspike/api/report.js';
import { applyAnswerSchema } from '@handspike/api/requests.js';
import { versionHeader } from '@handspike/api/version.js';
import { NoStateFolderError } from '@handspike/service/state-folder.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { hub } from '../application.js';
import { nodeACheckout, nodeReporter, writeCheckout } from '../apply/fixture.js';
import { behindStore } from '../database/behind.js';
import { nodeCredentials } from '../database/credentials.js';
import { openDatabase } from '../database/open.js';
import { runStore } from '../database/runs.js';
import { nodeStateStore } from '../database/stores.js';
import { defaultDatabasePath } from './serve.js';

let home = '';

beforeEach(() => {
  home = makeScratchDirectory('hub-serve');
});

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
  const mock = mockProcess({ argv: ['serve', '--listen', '127.0.0.1:0'], env: {} });
  expect(await hub.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('XDG_STATE_HOME and HOME');
});

test('serve puts the database under HOME, listens, and stops when told to', async () => {
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0'],
    env: { HOME: home },
  });
  const running = hub.run({ process: mock });
  const database = join(home, '.local', 'state', 'handspike-hub', 'hub.db');
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
  expect(existsSync(database)).toBe(true);

  const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
  const health = await fetch(`http://127.0.0.1:${port}/api/v1/health`);
  expect(health.status).toBe(200);
  expect((await fetch(`http://127.0.0.1:${port}/api/v1/other`)).status).toBe(426);

  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve makes its default folder its own alone, even when service install made it first', async () => {
  const folder = join(home, '.local', 'state', 'handspike-hub');
  mkdirSync(folder, { mode: 0o755, recursive: true });
  const mock = mockProcess({ argv: ['serve', '--listen', '127.0.0.1:0'], env: { HOME: home } });
  const running = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve takes the database and the address from the environment', async () => {
  const database = join(home, 'chosen.db');
  const mock = mockProcess({
    argv: ['serve'],
    env: { HANDSPIKE_HUB_DATABASE: database, HANDSPIKE_HUB_LISTEN: '127.0.0.1:0' },
  });
  const running = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
  expect(existsSync(database)).toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
});

// Runs serve from `home` as the working folder until it listens, then stops it.
async function serveFromHome(argv: string[], env: Record<string, string>): Promise<string> {
  const mock = mockProcess({
    argv: [...argv, '--listen', '127.0.0.1:0'],
    cwd: home,
    env: { HOME: join(home, 'home'), ...env },
  });
  const running = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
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
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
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
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];

    const operator = openDatabase(database);
    const nodeA = nodeIdentitySchema.parse('node-a');
    try {
      const { cliCredential } = nodeCredentials(operator).pair(nodeA, new Date().toISOString());
      const status = () =>
        fetch(`http://127.0.0.1:${port}/api/v1/status`, {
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
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    const operator = openDatabase(database);
    const { cliCredential } = nodeCredentials(operator).pair(
      nodeIdentitySchema.parse('node-a'),
      new Date().toISOString(),
    );
    operator.close();
    const headers = {
      Authorization: authorizationHeader(cliCredential),
      [versionHeader]: `cli/${Package.version}`,
    };
    const plan = await fetch(`http://127.0.0.1:${port}/api/v1/plan`, {
      body: '{}',
      headers,
      method: 'POST',
    });
    expect(plan.status).toBe(503);
    expect(await plan.json()).toEqual({ code: 'no_fleet_configuration' });
    const state = await fetch(`http://127.0.0.1:${port}/api/v1/state`, { headers });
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
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let stopped = false;
  try {
    await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];

    const operator = openDatabase(database);
    const nodeA = nodeIdentitySchema.parse('node-a');
    try {
      const { agentCredential } = nodeCredentials(operator).pair(nodeA, new Date().toISOString());
      const entry = {
        kind: 'observed',
        occurredAt: new Date().toISOString(),
        payload: { provider: 'git', status: 'absent' },
        sequence: 1,
      } as const;
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/report`, {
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
    nodeCredentials(before).pair(nodeA, at, 'http://node-a.example.com:7421');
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
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--database', database],
    env: {},
  });
  const running = hub.run({ process: mock });
  let code: number | undefined;
  try {
    await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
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
  const mock = mockProcess({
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
  const mock = mockProcess({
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
  const mock = mockProcess({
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
    await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
    const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
    const operator = openDatabase(database);
    let agentCredential = '';
    try {
      agentCredential = nodeCredentials(operator).pair(
        nodeIdentitySchema.parse('node-a'),
        new Date().toISOString(),
      ).agentCredential;
    } finally {
      operator.close();
    }
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/report`, {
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
  const agent = Bun.serve({
    fetch: async (request) => {
      const body = (await request.json()) as { run: string };
      pushed.push(body.run);
      return Response.json(
        {
          entry: { digest: 'c'.repeat(64), log: reporter.log, sequence: 1000 },
          outcome: 'accepted',
          run: body.run,
        },
        { status: 202 },
      );
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const operator = openDatabase(database);
    let agentCredential = '';
    try {
      agentCredential = nodeCredentials(operator).pair(
        nodeA,
        new Date().toISOString(),
        `http://127.0.0.1:${agent.port}`,
      ).agentCredential;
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
    const mock = mockProcess({
      argv: ['serve', '--listen', '127.0.0.1:0', '--database', database, '--fleet', checkout],
      env: {},
    });
    const running = hub.run({ process: mock });
    try {
      await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
      const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
      const response = await fetch(`http://127.0.0.1:${port}/api/v1/report`, {
        body: JSON.stringify(sent),
        headers: {
          Authorization: authorizationHeader(agentCredential),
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
  } finally {
    await agent.stop(true);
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
  const agent = Bun.serve({
    fetch: async (request) => {
      const body = (await request.json()) as { run: string };
      pushed.push(body.run);
      await gate.promise;
      return Response.json(
        {
          entry: { digest: 'c'.repeat(64), log: reporter?.log, sequence: 1000 },
          outcome: 'accepted',
          run: body.run,
        },
        { status: 202 },
      );
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const operator = openDatabase(database);
    let cliCredential = '';
    try {
      cliCredential = nodeCredentials(operator).pair(
        nodeA,
        new Date().toISOString(),
        `http://127.0.0.1:${agent.port}`,
      ).cliCredential;
      reporter = nodeReporter(operator, nodeA, () => new Date().toISOString());
      reporter.report({ version: Package.version });
    } finally {
      operator.close();
    }
    const mock = mockProcess({
      argv: ['serve', '--listen', '127.0.0.1:0', '--database', database, '--fleet', checkout],
      env: {},
    });
    const running = hub.run({ process: mock });
    try {
      await expect.poll(() => mock.stderr.text).toContain('Listening on 127.0.0.1:');
      const port = /Listening on 127\.0\.0\.1:(\d+)/.exec(mock.stderr.text)?.[1];
      const applying = fetch(`http://127.0.0.1:${port}${applyPath}`, {
        body: '{}',
        headers: {
          Authorization: authorizationHeader(cliCredential),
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
  } finally {
    await agent.stop(true);
  }
});
