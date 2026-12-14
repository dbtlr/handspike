import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import type { access } from 'node:fs/promises';
import { join } from 'node:path';

import {
  parseAnswer,
  parseReply,
  writeCall,
  writeHello,
  writeProbe,
} from '@handspike/api/connection.js';
import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { newInstanceIdentity, newRunIdentity } from '@handspike/api/identity.js';
import { publicationSchema, inventorySequenceHeader } from '@handspike/api/inventory.js';
import type { Publication } from '@handspike/api/inventory.js';
import {
  apiPrefix,
  healthPath,
  inventoryPath,
  reportPath,
  runsPath,
  updatePath,
} from '@handspike/api/paths.js';
import { reportSchema } from '@handspike/api/report.js';
import type { Report } from '@handspike/api/report.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import { versionHeader } from '@handspike/api/version.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import type { MockFields } from '@loomcli/testing';
import type { ServerWebSocket } from 'bun';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { agent } from '../application.js';
import { daemonPath } from '../launch-daemon/plist.js';
import type { logChanges } from '../report/capture.js';
import { interruptedDetail, stoppedAtStartDetail } from '../runs/at-start.js';
import { NoUserIdsError, RunsAsRootError } from '../serve-rules.js';
import { serviceLabel } from '../service.js';
import { otherAnchor, serveStandInHub } from '../stand-in-hub.js';
import type { StandInTalk } from '../stand-in-hub.js';
import { readCheckInInterval, writeCheckInInterval } from '../state/check-in-interval.js';
import { readCredentials, writeCredentials } from '../state/credentials.js';
import type { CredentialStore } from '../state/credentials.js';
import { agentStatePaths, lockStateFolder, prepareStateFolder } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { openLocalLog } from '../state/log.js';
import { readUpdateRecord } from '../state/update-record.js';
import { reportFacts, runningAccount } from './serve.js';

// Whether the Agent's LaunchDaemon file reads as installed, which a test cannot make for real, since
// it sits in /Library/LaunchDaemons.
const daemon = vi.hoisted(() => ({ installed: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<{ readonly access: typeof access }>();
  return {
    ...fs,
    access: async (...args: Parameters<typeof access>) => {
      if (!daemon.installed || args[0] !== daemonPath(serviceLabel)) {
        await fs.access(...args);
      }
    },
  };
});

// Whether the capture's logging fails, as an append to a full disk would.
// It counts the captures that logged, so a test can tell a prompt report from a check-in.
const logging = vi.hoisted(() => ({ captures: 0, fails: false }));

vi.mock('../report/capture.js', async (importOriginal) => {
  const capture = await importOriginal<{ readonly logChanges: typeof logChanges }>();
  return {
    ...capture,
    logChanges: (...args: Parameters<typeof logChanges>) => {
      if (logging.fails) {
        throw new Error('the disk is full');
      }
      logging.captures += 1;
      return capture.logChanges(...args);
    },
  };
});

const uid = process.getuid?.() ?? 0;
let scratch = '';
let state = '';

// A stand-in for the Hub's report route, over TLS under a trust anchor: it keeps each report it is
// sent, with its headers, and answers that it holds the last entry sent, unless a test sets
// `answer`. It accepts the Agent connection, and counts it.
type FakeHub = {
  origin: string;
  anchor: string;
  connections: { opened: number; closed: number };
  inventories: Publication[];
  received: { report: Report; authorization: string | null; version: string | null }[];
  answer: ((report: Report) => Response) | undefined;
  /** How the test plays the Hub's end of the Agent connection; without it the Hub sends nothing. */
  talk: StandInTalk | undefined;
  stop: () => Promise<void>;
};
let hub: FakeHub;

async function startFakeHub(): Promise<FakeHub> {
  const fake: FakeHub = {
    anchor: '',
    answer: undefined,
    connections: { closed: 0, opened: 0 },
    inventories: [],
    origin: '',
    received: [],
    stop: async () => {},
    talk: undefined,
  };
  const served = await serveStandInHub({
    acceptConnections: true,
    handle: async (request) => {
      if (new URL(request.url).pathname === inventoryPath) {
        fake.inventories.push(publicationSchema.parse(await request.json()));
        return new Response(null, { status: fake.inventories.length === 1 ? 503 : 204 });
      }
      if (new URL(request.url).pathname !== reportPath) {
        return new Response(null, { status: 404 });
      }
      const report = reportSchema.parse(await request.json());
      fake.received.push({
        authorization: request.headers.get('Authorization'),
        report,
        version: request.headers.get(versionHeader),
      });
      if (fake.answer !== undefined) {
        return fake.answer(report);
      }
      const last = report.entries.at(-1);
      return Response.json({
        ...(last === undefined ? {} : { last: { digest: last.digest, sequence: last.sequence } }),
        log: report.log.identity,
        outcome: 'recorded',
      });
    },
    talk: {
      message: (socket, frame) => fake.talk?.message?.(socket, frame),
      open: (socket) => fake.talk?.open?.(socket),
    },
  });
  fake.origin = served.origin;
  fake.anchor = served.anchor;
  fake.connections = served.connections;
  fake.stop = served.stop;
  return fake;
}

beforeEach(async () => {
  scratch = makeScratchDirectory('agent-serve');
  state = join(scratch, 'state');
  hub = await startFakeHub();
});

// Every Agent `startServe` started, which teardown stops, so a failed assertion leaves none running.
let started: { mock: ReturnType<typeof mockProcess>; running: Promise<unknown> }[] = [];

afterEach(async () => {
  const stopping = started;
  started = [];
  for (const { mock } of stopping) {
    mock.signals.raise('SIGTERM');
  }
  await Promise.allSettled(stopping.map(async ({ running }) => running));
  daemon.installed = false;
  logging.fails = false;
  logging.captures = 0;
  await hub.stop();
});

// Pairs the state folder with the fake Hub as `node-a`, holding the hash of `hubCredential`, and
// gives the Agent's credential.
function pairWithFakeHub(hubCredential = newCredential('hub')): string {
  const agentCredential = newCredential('agent');
  prepareStateFolder(state, uid, process.platform, () => {});
  writeCredentials(
    agentStatePaths(state).credentials,
    {
      agent_credential: agentCredential,
      hub_anchor: hub.anchor,
      hub_credential_sha256: credentialHash(hubCredential),
      hub_origin: hub.origin,
      node: 'node-a',
    },
    process.platform,
  );
  return agentCredential;
}

const serveProcess = (fields: Partial<MockFields> = {}) =>
  mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state],
    env: { HOME: join(scratch, 'home') },
    platform: process.platform,
    uid,
    ...fields,
  });

const listening = /Listening on 127\.0\.0\.1:(\d+)/u;

// Starts serve, waits until it listens, and gives the run, its mock, and its port.
async function startServe(fields: Partial<MockFields> = {}) {
  const mock = serveProcess(fields);
  const running = agent.run({ process: mock });
  started.push({ mock, running });
  await expect.poll(() => mock.stderr.text).toMatch(listening);
  const port = Number(listening.exec(mock.stderr.text)?.[1]);
  return { mock, port, running };
}

const logIdentityOf = (text: string): string | undefined =>
  /log (?<identity>[0-9a-f-]{36})/u.exec(text)?.groups?.identity;

test('serve answers health as the Agent and refuses another path without the version header', async () => {
  const { mock, port, running } = await startServe();
  const health = await fetch(`http://127.0.0.1:${port}${healthPath}`);
  expect(health.status).toBe(200);
  expect(healthAnswerSchema.parse(await health.json())).toMatchObject({
    program: 'agent',
    status: 'ok',
  });
  expect((await fetch(`http://127.0.0.1:${port}${apiPrefix}/other`)).status).toBe(426);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('serve says the address, the state folder, the instance, and the log identity on one line', async () => {
  const { mock, running } = await startServe();
  const line = mock.stderr.text.split('\n').find((each) => listening.test(each)) ?? '';
  expect(line).toContain(`state folder ${state}`);
  expect(line).toMatch(/instance [0-9a-f-]{36}/u);
  expect(logIdentityOf(line)).toBeDefined();
  expect(line).toContain('not paired');
  mock.signals.raise('SIGTERM');
  await running;
});

test('a paired serve accepts the Hub credential on status, and names no credential in its line', async () => {
  hub.answer = () => Response.json({ code: 'unauthenticated' }, { status: 401 });
  const hubCredential = newCredential('hub');
  const agentCredential = newCredential('agent');
  prepareStateFolder(state, uid, process.platform, () => {});
  writeCredentials(
    agentStatePaths(state).credentials,
    {
      agent_credential: agentCredential,
      hub_anchor: hub.anchor,
      hub_credential_sha256: credentialHash(hubCredential),
      hub_origin: hub.origin,
      node: 'node-a',
    },
    process.platform,
  );
  const { mock, port, running } = await startServe();
  // The Hub refuses the report, and the warning names no credential either.
  await expect
    .poll(() => mock.stderr.text)
    .toMatch(/report to the Hub got no answer: the Hub answered HTTP 401/u);
  const line = mock.stderr.text.split('\n').find((each) => listening.test(each)) ?? '';
  expect(line).toContain('Node node-a');
  for (const secret of [hubCredential, agentCredential, 'hs_']) {
    expect(mock.stderr.text).not.toContain(secret);
  }
  const status = (credential: string) =>
    fetch(`http://127.0.0.1:${port}/api/v1/status`, {
      headers: {
        Authorization: authorizationHeader(credential),
        [versionHeader]: `hub/${Package.version}`,
      },
    });
  const accepted = await status(hubCredential);
  expect(accepted.status).toBe(200);
  expect(agentStatusSchema.parse(await accepted.json())).toMatchObject({ node: 'node-a' });
  expect((await status(newCredential('hub'))).status).toBe(401);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('a second serve on the same state folder fails at once with the lock error', async () => {
  const first = await startServe();
  const second = serveProcess();
  expect(await agent.run({ process: second })).toBe(75);
  expect(second.stderr.text).toContain('Another Agent is already running');
  first.mock.signals.raise('SIGTERM');
  expect(await first.running).toBe(143);
  // The lock is released when serve stops.
  const third = await startServe();
  third.mock.signals.raise('SIGTERM');
  expect(await third.running).toBe(143);
});

test('entries appended in one run are read back after a restart, under the same log identity', async () => {
  const first = await startServe();
  const identity = logIdentityOf(first.mock.stderr.text);
  first.mock.signals.raise('SIGTERM');
  await first.running;

  const paths = agentStatePaths(state);
  const log = openLocalLog({ now: new Date().toISOString(), paths, platform: process.platform });
  log.append({ kind: 'observed', occurredAt: '2026-11-30T00:00:00.000Z', payload: { a: 1 } });
  log.close();

  const second = await startServe();
  expect(logIdentityOf(second.mock.stderr.text)).toBe(identity);
  second.mock.signals.raise('SIGTERM');
  await second.running;

  const again = openLocalLog({ now: new Date().toISOString(), paths, platform: process.platform });
  try {
    expect(again.identity.identity).toBe(identity);
    expect(again.readSince(0, 10).map((entry) => entry.payload)).toEqual([{ a: 1 }]);
  } finally {
    again.close();
  }
});

test('a paired serve checks in with its Hub at once: an empty report, then what it captured', async () => {
  const agentCredential = pairWithFakeHub();
  const { mock, running } = await startServe();
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(2);
  const [first, second] = hub.received;
  expect(first?.authorization).toBe(authorizationHeader(agentCredential));
  expect(first?.version).toBe(`agent/${Package.version}`);
  expect(first?.report.after).toBeUndefined();
  expect(first?.report.entries).toEqual([]);
  expect(first?.report).toMatchObject({
    completedAttempts: [],
    intervalSeconds: 900,
    log: { identity: logIdentityOf(mock.stderr.text) },
    versions: { agent: Package.version },
  });
  expect(first?.report.formulas.length).toBeGreaterThan(0);
  expect(second?.report.entries.length).toBeGreaterThan(0);
  expect(second?.report.entries.every((entry) => entry.kind === 'observed')).toBe(true);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  expect(readdirSync(agentStatePaths(state).logFolder)).toEqual(['agent.db']);
});

test('a paired serve holds the Agent connection open while it serves, and closes it when it stops', async () => {
  pairWithFakeHub();
  const { mock, running } = await startServe();
  await expect.poll(() => hub.connections.opened).toBe(1);
  expect(hub.connections.closed).toBe(0);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  await expect.poll(() => hub.connections.closed).toBe(1);
});

// Plays the Hub's end of the Agent connection: on open it presents `credential` in a hello as the
// Hub at `version`, and it keeps what the Agent sends. `probe` and `call` send a frame and resolve
// with the Agent's reply or answer.
function hubEnd(credential: string, version = Package.version) {
  let socket: ServerWebSocket | undefined;
  const replies = new Set<string>();
  const answers = new Map<string, { status: number; body: unknown }>();
  hub.talk = {
    message: (_socket, frame) => {
      const reply = parseReply(frame);
      if (reply !== undefined) {
        replies.add(reply);
      }
      const answer = parseAnswer(frame);
      if (answer !== undefined) {
        answers.set(answer.id, { body: answer.body, status: answer.status });
      }
    },
    open: (opened) => {
      socket = opened;
      opened.send(writeHello({ program: 'hub', version }, credential));
    },
  };
  return {
    answers,
    call: async (name: string, body?: unknown) => {
      const id = crypto.randomUUID();
      socket?.send(writeCall({ body, id, name }));
      await expect.poll(() => answers.has(id)).toBe(true);
      return answers.get(id)!;
    },
    opened: () => socket !== undefined,
    probe: async () => {
      const id = crypto.randomUUID();
      socket?.send(writeProbe(id));
      await expect.poll(() => replies.has(id)).toBe(true);
    },
  };
}

test('once the Agent answers the first probe after the hello, it reports promptly without capturing', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const end = hubEnd(hubCredential);
  const { mock, running } = await startServe();
  // The check-in at start captures and reports; the connection is then open, and not yet for calls.
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(2);
  await expect.poll(end.opened).toBe(true);
  await Bun.sleep(200);
  const reports = hub.received.length;
  const captures = logging.captures;
  expect(captures).toBeGreaterThanOrEqual(1);
  await end.probe();
  await expect.poll(() => hub.received.length).toBeGreaterThan(reports);
  // The prompt report sends what follows the entries the Hub held, and carries no drift. This
  // stand-in answers a report of no entries without naming what it holds, so the loop then sends
  // the log again, as it does after any such answer.
  expect(hub.received[reports]?.report.after).toBeDefined();
  expect(hub.received[reports]?.report.entries).toEqual([]);
  expect(hub.received[reports]?.report.drift).toBeUndefined();
  await Bun.sleep(300);
  const settled = hub.received.length;
  // A later probe on the same connection makes no other report.
  await end.probe();
  await Bun.sleep(300);
  expect(hub.received.length).toBe(settled);
  expect(logging.captures).toBe(captures);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('a paired serve serves the Hub’s calls on the connection, and keeps no sudo password or Hub credential', async () => {
  const hubCredential = newCredential('hub');
  const agentCredential = pairWithFakeHub(hubCredential);
  const sudoPassword = 'example-sudo-password-2';
  const end = hubEnd(hubCredential);
  const { mock, running } = await startServe();
  await expect.poll(end.opened).toBe(true);
  await end.probe();

  const status = await end.call('status');
  expect(status.status).toBe(200);
  expect(agentStatusSchema.parse(status.body)).toMatchObject({
    node: 'node-a',
    program: 'agent',
    version: Package.version,
  });
  const operation = {
    attended: false,
    barrier: false,
    formula: 'brew.formula',
    formulaVersion: 1,
    id: 'brew.formula:jq',
    inputs: { name: 'jq' },
    requires: [],
  };
  const push = {
    log: newRunIdentity(),
    operations: [operation],
    run: newRunIdentity(),
    sudoPassword,
  };
  // A push naming a log that is not the Agent's is refused before anything runs.
  const refused = await end.call('run', push);
  expect(refused).toEqual({ body: { code: 'log_changed' }, status: 409 });
  const malformed = await end.call('run', { ...push, extra: sudoPassword });
  expect(malformed.status).toBe(400);
  expect(await end.call('withdraw', { log: push.log, run: push.run })).toMatchObject({
    status: 409,
  });
  expect(await end.call('reboot')).toEqual({ body: { code: 'not_found' }, status: 404 });
  const update = await end.call('update', { attempt: sudoPassword });
  expect(update.status).toBe(422);
  expect(update.body).toMatchObject({ outcome: 'refused', reason: 'malformed' });

  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  const said = [JSON.stringify([...end.answers.values()]), mock.stderr.text, mock.stdout.text];
  for (const secret of [sudoPassword, hubCredential, agentCredential]) {
    expect(textsHolding(said, secret)).toEqual([]);
  }
  for (const secret of [sudoPassword, hubCredential]) {
    expect(scanFolder(state, secret).holding).toEqual([]);
  }
});

test('a call from a Hub at another version is refused 426, and the update call is still served', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const end = hubEnd(hubCredential, '99.0.0');
  const { mock, running } = await startServe();
  await expect.poll(end.opened).toBe(true);
  await end.probe();
  expect((await end.call('status')).status).toBe(426);
  const update = await end.call('update', {
    attempt: crypto.randomUUID(),
    binaries: {},
    target: 'linux-x64',
    version: '99.0.0',
  });
  expect(update.status).toBe(422);
  // This Agent runs through a runtime, so it is not built for a release target.
  expect(update.body).toMatchObject({ outcome: 'refused', reason: 'wrong_platform' });
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('a paired serve sends nothing to a Hub its anchor does not verify', async () => {
  const stranger = await serveStandInHub({
    acceptConnections: true,
    anchor: await otherAnchor(),
    handle: () => new Response(null, { status: 500 }),
  });
  try {
    pairWithFakeHub();
    // The store keeps the fake Hub's anchor, but names the stranger's origin.
    const paths = agentStatePaths(state);
    writeCredentials(
      paths.credentials,
      { ...readCredentials(paths.credentials), hub_origin: stranger.origin },
      process.platform,
    );
    const { mock, running } = await startServe();
    await expect.poll(() => mock.stderr.text).toMatch(/could not reach the Hub/u);
    mock.signals.raise('SIGTERM');
    await running;
    expect(stranger.connections.opened).toBe(0);
  } finally {
    await stranger.stop();
  }
});

test.each([
  [
    'holds no trust anchor, as a pairing bundle wrote it',
    ({ hub_anchor: _anchor, ...store }: CredentialStore) => store,
  ],
  [
    'names a plain HTTP Hub origin',
    (store: CredentialStore) => ({ ...store, hub_origin: 'http://127.0.0.1:1' }),
  ],
])(
  'a serve whose credential store %s is not paired: it never checks in and opens no Agent connection',
  async (_why, change) => {
    pairWithFakeHub();
    const paths = agentStatePaths(state);
    writeCredentials(
      paths.credentials,
      change(readCredentials(paths.credentials)),
      process.platform,
    );
    const { mock, running } = await startServe();
    expect(mock.stderr.text).toContain('not paired');
    await Bun.sleep(200);
    mock.signals.raise('SIGTERM');
    await running;
    expect(hub.received).toEqual([]);
    expect(hub.connections.opened).toBe(0);
  },
);

test('serve exits with an error when it cannot move its log aside for a conflict, and the next start serves', async () => {
  pairWithFakeHub();
  const { movedAside } = agentStatePaths(state);
  chmodSync(movedAside, 0o500);
  hub.answer = (report) =>
    Response.json({ code: 'log_conflict', log: report.log.identity }, { status: 409 });
  const { mock, running } = await startServe();
  const identity = logIdentityOf(mock.stderr.text);
  const code = await running;
  expect(code).not.toBe(0);
  expect(code).not.toBe(143);
  expect(mock.stderr.text).toMatch(/could not move log .* aside/u);
  chmodSync(movedAside, 0o700);
  hub.answer = undefined;
  const again = await startServe();
  expect(logIdentityOf(again.mock.stderr.text)).toBe(identity);
  again.mock.signals.raise('SIGTERM');
  expect(await again.running).toBe(143);
});

test('serve exits with an error when an entry cannot be appended to its log, and the next start serves', async () => {
  pairWithFakeHub();
  logging.fails = true;
  const { mock, running } = await startServe();
  const identity = logIdentityOf(mock.stderr.text);
  const code = await running;
  expect(code).not.toBe(0);
  expect(code).not.toBe(143);
  expect(mock.stderr.text).toContain('the disk is full');
  // It stopped cleanly: the lock is free and the log is the one the next start recovers.
  logging.fails = false;
  const again = await startServe();
  expect(logIdentityOf(again.mock.stderr.text)).toBe(identity);
  again.mock.signals.raise('SIGTERM');
  expect(await again.running).toBe(143);
});

test('serve takes the check-in interval it reports from --check-in-interval', async () => {
  pairWithFakeHub();
  const { mock, running } = await startServe({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state, '--check-in-interval', '60'],
  });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.intervalSeconds).toBe(60);
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve runs at the check-in interval it keeps in place of --check-in-interval', async () => {
  pairWithFakeHub();
  writeCheckInInterval(agentStatePaths(state).checkInInterval, 120, process.platform);
  const { mock, running } = await startServe({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state, '--check-in-interval', '60'],
  });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.intervalSeconds).toBe(120);
  mock.signals.raise('SIGTERM');
  await running;
});

test('a paired serve keeps the check-in interval the Hub names, and its prompt report names it', async () => {
  pairWithFakeHub();
  hub.answer = (report) => recorded(report, undefined, 600);
  const { mock, running } = await startServe({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state, '--check-in-interval', '60'],
  });
  await expect
    .poll(() => hub.received.some(({ report }) => report.intervalSeconds === 600))
    .toBe(true);
  expect(hub.received[0]?.report.intervalSeconds).toBe(60);
  expect(readCheckInInterval(agentStatePaths(state).checkInInterval)).toEqual({ seconds: 600 });
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test.each(['0', '-5', '1.5', 'soon'])(
  'serve refuses a check-in interval of %s before it touches anything',
  async (value) => {
    const mock = serveProcess({
      argv: ['serve', '--listen', '127.0.0.1:0', '--state', state, '--check-in-interval', value],
    });
    expect(await agent.run({ process: mock })).toBe(2);
    expect(mock.stderr.text).toContain('--check-in-interval');
    expect(existsSync(state)).toBe(false);
  },
);

test('an unpaired serve never checks in: it captures nothing and reports nothing', async () => {
  const { mock, running } = await startServe();
  await Bun.sleep(200);
  mock.signals.raise('SIGTERM');
  await running;
  expect(hub.received).toEqual([]);
  const log = openLocalLog({
    now: new Date().toISOString(),
    paths: agentStatePaths(state),
    platform: process.platform,
  });
  try {
    expect(log.lastSequence()).toBe(0);
  } finally {
    log.close();
  }
});

test('serve refuses to run as root and touches nothing', async () => {
  const mock = serveProcess({ uid: 0 });
  expect(await agent.run({ process: mock })).toBe(77);
  expect(mock.stderr.text).toContain('The Agent never runs as root.');
  expect(existsSync(state)).toBe(false);
});

test('the login-session agent refuses to run while the LaunchDaemon is installed, touching nothing', async () => {
  daemon.installed = true;
  const mock = serveProcess({
    env: { HANDSPIKE_AGENT_UNIT: 'login-session', HOME: join(scratch, 'home') },
  });
  expect(await agent.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('LaunchDaemon');
  expect(mock.stderr.text).toContain('handspike-agent service uninstall');
  expect(existsSync(state)).toBe(false);
});

test('the LaunchDaemon itself, with no login-session marker, serves', async () => {
  daemon.installed = true;
  const { mock, running } = await startServe();
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('a bad listen address fails before the state folder is touched', async () => {
  const mock = serveProcess({ argv: ['serve', '--listen', 'nowhere', '--state', state] });
  expect(await agent.run({ process: mock })).toBe(64);
  expect(existsSync(state)).toBe(false);
});

test('serve resolves a relative state folder against the working folder', async () => {
  const { mock, running } = await startServe({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', 'relative'],
    cwd: scratch,
  });
  expect(mock.stderr.text).toContain(`state folder ${join(scratch, 'relative')}`);
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve with no state folder given keeps its state under HOME', async () => {
  const home = join(scratch, 'home');
  const { mock, running } = await startServe({ argv: ['serve', '--listen', '127.0.0.1:0'] });
  expect(
    existsSync(join(home, '.local', 'state', 'handspike-agent', 'state', 'log', 'agent.db')),
  ).toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
});

test('an unreadable credential store stops the start before the log is opened', async () => {
  mkdirSync(state, { mode: 0o700 });
  writeFileSync(join(state, 'credentials.json'), 'not json');
  const mock = serveProcess();
  expect(await agent.run({ process: mock })).toBe(78);
  expect(mock.stderr.text).toContain('credentials.json');
  expect(existsSync(join(state, 'log'))).toBe(false);
});

// Writes an update record expecting `version`, and a staged file the start is to clear.
function expectVersion(version: string): { attempt: string; paths: AgentStatePaths } {
  const paths = agentStatePaths(state);
  const attempt = crypto.randomUUID();
  mkdirSync(join(paths.staged, 'attempt'), { mode: 0o700, recursive: true });
  writeFileSync(join(paths.staged, 'attempt', 'agent'), 'binary');
  writeFileSync(paths.update, JSON.stringify({ completed: [], expected: { attempt, version } }));
  return { attempt, paths };
}

const agentBinary = '/opt/bin/handspike-agent';
const cliBinary = '/opt/bin/handspike';
const versionOf = (name: string, version: string) => () => ({ stdout: `${name} v${version}\n` });

test('serve completes an expected attempt at start when the Agent and the CLI beside it state its version', async () => {
  const { attempt, paths } = expectVersion(Package.version);
  const asked: string[] = [];
  const { mock, running } = await startServe({
    program: [agentBinary],
    programs: {
      [agentBinary]: (call) => (
        asked.push(call.command),
        versionOf('handspike-agent', Package.version)()
      ),
      [cliBinary]: (call) => (asked.push(call.command), versionOf('handspike', Package.version)()),
    },
  });
  expect(asked.toSorted()).toEqual([cliBinary, agentBinary].toSorted());
  expect(readdirSync(paths.staged)).toEqual([]);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [attempt] });
  mock.signals.raise('SIGTERM');
  await running;
});

test.each([
  ['the CLI is missing', { [agentBinary]: versionOf('handspike-agent', Package.version) }],
  [
    'the CLI is at another version',
    {
      [agentBinary]: versionOf('handspike-agent', Package.version),
      [cliBinary]: versionOf('handspike', '0.0.1-other'),
    },
  ],
])('serve discards an expected attempt at start when %s', async (_name, programs) => {
  const { paths } = expectVersion(Package.version);
  const { mock, running } = await startServe({ program: [agentBinary], programs });
  expect(readdirSync(paths.staged)).toEqual([]);
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve discards an expected attempt, asking no binary, when it has no binary of its own', async () => {
  const { paths } = expectVersion(Package.version);
  const { mock, running } = await startServe({ program: ['/usr/bin/bun', '/work/main.ts'] });
  expect(readUpdateRecord(paths.update)).toEqual({ completed: [] });
  mock.signals.raise('SIGTERM');
  await running;
});

test('a report names the CLI beside the Agent and the build target its asset names', async () => {
  pairWithFakeHub();
  const { mock, running } = await startServe({
    program: [agentBinary],
    programs: {
      [agentBinary]: versionOf('handspike-agent', Package.version),
      [cliBinary]: versionOf('handspike', Package.version),
    },
    release: {
      build: 'distributed',
      release: {
        asset: 'handspike-agent-linux-x64-musl',
        channel: 'stable',
        repository: 'example/handspike',
        version: Package.version,
      },
    },
  });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.versions).toEqual({
    agent: Package.version,
    cli: Package.version,
    target: 'linux-x64-musl',
  });
  mock.signals.raise('SIGTERM');
  await running;
});

test('a CLI placed while the Agent runs is named by the report after the next check-in', async () => {
  pairWithFakeHub();
  let placed = false;
  hub.answer = (report) => {
    const first = !placed;
    placed = true;
    // A new capture scope makes the Agent check in again at once.
    return recorded(report, first ? { files: [], workspaceRoot: 'workspaces' } : undefined);
  };
  const { mock, running } = await startServe({
    program: [agentBinary],
    programs: {
      [agentBinary]: versionOf('handspike-agent', Package.version),
      [cliBinary]: () => (placed ? { stdout: `handspike v${Package.version}\n` } : { code: 127 }),
    },
  });
  await expect
    .poll(() => hub.received.some(({ report }) => report.versions.cli === Package.version))
    .toBe(true);
  expect(hub.received[0]?.report.versions).toEqual({ agent: Package.version });
  mock.signals.raise('SIGTERM');
  await running;
});

test('a report names no CLI version and no target when none is known', async () => {
  pairWithFakeHub();
  const { mock, running } = await startServe();
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.versions).toEqual({ agent: Package.version });
  mock.signals.raise('SIGTERM');
  await running;
});

test('serve closes the log when it stops, so no write-ahead log file is left', async () => {
  const { mock, running } = await startServe();
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  expect(readdirSync(agentStatePaths(state).logFolder)).toEqual(['agent.db']);
});

test('serve releases the lock when it cannot remove a leftover temporary file', async () => {
  const paths = agentStatePaths(state);
  mkdirSync(join(paths.folder, 'credentials.json.tmp-0123'), { mode: 0o700, recursive: true });
  const mock = serveProcess();
  expect(await agent.run({ process: mock })).not.toBe(0);
  lockStateFolder(paths).release();
});

test('serve says where an old log it moved aside went', async () => {
  const paths = agentStatePaths(state);
  mkdirSync(paths.logFolder, { mode: 0o700, recursive: true });
  writeFileSync(paths.log, 'not a database '.repeat(100));
  const { mock, running } = await startServe();
  expect(mock.stderr.text).toContain(paths.movedAside);
  mock.signals.raise('SIGTERM');
  await running;
});

// Opens a connection to the port and writes `text` on it, as raw HTTP. Gives the first line of the
// answer, once one comes, and when the connection closes.
async function rawConnection(port: number, text: string) {
  let answer = '';
  const { promise: firstLine, resolve: answered } = Promise.withResolvers<string>();
  const { promise: closed, resolve: close } = Promise.withResolvers<'closed'>();
  await Bun.connect({
    hostname: '127.0.0.1',
    port,
    socket: {
      close: () => {
        answered(answer.split('\r\n')[0] ?? '');
        close('closed');
      },
      data: (_socket, data) => {
        answer += data.toString();
        if (answer.includes('\r\n')) {
          answered(answer.split('\r\n')[0] ?? '');
        }
      },
      open: (socket) => {
        socket.write(text);
      },
    },
  });
  return { closed, firstLine };
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | 'timed out'> {
  const timeout = async () => {
    await Bun.sleep(ms);
    return 'timed out' as const;
  };
  return Promise.race([promise, timeout()]);
}

test('serve takes a body larger than Bun’s default limit, which the update call bounds itself', async () => {
  const { mock, port, running } = await startServe();
  const { firstLine } = await rawConnection(
    port,
    `POST ${updatePath} HTTP/1.1\r\nHost: agent\r\nContent-Length: 200000000\r\n\r\n`,
  );
  expect(await firstLine).toBe('HTTP/1.1 426 Upgrade Required');
  mock.signals.raise('SIGTERM');
  await running;
});

test('stopping closes a connection with a request still arriving, rather than wait for it', async () => {
  const { mock, port, running } = await startServe();
  const { closed } = await rawConnection(port, `GET ${healthPath} HTTP/1.1\r\nHost: agent\r\n`);
  await Bun.sleep(50);
  mock.signals.raise('SIGTERM');
  expect(await within(running, 1000)).toBe(143);
  expect(await within(closed, 1000)).toBe('closed');
});

test('runningAccount refuses a system without user IDs, and root, each with its own code', () => {
  expect(() => runningAccount({ uid: undefined })).toThrow(NoUserIdsError);
  expect(() => runningAccount({ uid: 0 })).toThrow(RunsAsRootError);
  expect(NoUserIdsError.code).toBe('no-user-ids');
  expect(runningAccount({ uid: 501 })).toBe(501);
});

// What an entry says: a run entry's event, an operation entry's operation and status.
function whatOf({ kind, payload }: Report['entries'][number]): string {
  const fields = payload as Record<string, unknown>;
  if (kind === 'run') {
    return String(fields.event);
  }
  if (kind === 'operation') {
    return `${String(fields.operation)} ${String(fields.status)}`;
  }
  return '';
}

// Each entry the fake Hub was sent, once, in sequence order, as `<kind> <what>`.
function sentStory(): string[] {
  const seen = new Map<number, string>();
  for (const { report } of hub.received) {
    for (const entry of report.entries) {
      seen.set(entry.sequence, `${entry.kind} ${whatOf(entry)}`.trim());
    }
  }
  return [...seen.entries()].toSorted(([a], [b]) => a - b).map(([, line]) => line);
}

// The story with each run of `observed` entries folded into one line.
const folded = (lines: readonly string[]): string[] =>
  lines.filter((line, index) => line !== 'observed' || lines[index - 1] !== 'observed');

test('a paired serve accepts a pushed run, logs each status, captures, and ends it', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const { mock, port, running } = await startServe();
  // The check-in at start has reported, so the Hub knows the log a push names.
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(2);
  const log = hub.received[0]?.report.log.identity;
  const run = newRunIdentity();
  const response = await fetch(`http://127.0.0.1:${port}${runsPath}`, {
    body: JSON.stringify({
      log,
      operations: [
        {
          attended: false,
          barrier: false,
          formula: 'no.such-formula',
          formulaVersion: 1,
          id: 'no.such-formula:x',
          inputs: {},
          requires: [],
        },
      ],
      run,
    }),
    headers: {
      Authorization: authorizationHeader(hubCredential),
      [versionHeader]: `hub/${Package.version}`,
    },
    method: 'POST',
  });
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ entry: { log }, outcome: 'accepted', run });
  await expect.poll(() => sentStory().at(-1), { timeout: 30_000 }).toBe('run ended');
  // The capture before the end logs only what changed since the one at start, which may be nothing.
  expect(folded(sentStory()).filter((line) => line !== 'observed')).toEqual([
    'run accepted',
    'operation no.such-formula:x failed',
    'run ended',
  ]);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
}, 60_000);

test('a paired serve ends at its start the runs its log held, after the capture at start', async () => {
  pairWithFakeHub();
  const paths = agentStatePaths(state);
  const log = openLocalLog({ now: new Date().toISOString(), paths, platform: process.platform });
  const run = newRunIdentity();
  const at = '2026-12-01T00:00:00.000Z';
  log.append({
    kind: 'run',
    occurredAt: at,
    payload: { event: 'accepted', operations: ['a:1', 'b:1'], run },
  });
  log.append({
    kind: 'operation',
    occurredAt: at,
    payload: { operation: 'a:1', run, status: 'working' },
  });
  log.close();

  const { mock, running } = await startServe();
  await expect.poll(() => sentStory().at(-1), { timeout: 30_000 }).toBe('run ended');
  expect(folded(sentStory())).toEqual([
    'run accepted',
    'operation a:1 working',
    'operation a:1 failed',
    'operation b:1 skipped',
    'observed',
    'run ended',
  ]);
  const settled = [3, 4].map(
    (sequence) =>
      hub.received
        .flatMap(({ report }) => report.entries)
        .find((entry) => entry.sequence === sequence)?.payload,
  );
  expect(settled).toEqual([
    { detail: interruptedDetail, interrupted: true, operation: 'a:1', run, status: 'failed' },
    { detail: stoppedAtStartDetail, operation: 'b:1', run, status: 'skipped' },
  ]);
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
}, 60_000);

// The answer a Hub gives a recorded report: the last entry held, a capture scope when `scope`, and
// a check-in interval when `interval`.
function recorded(
  report: Report,
  scope?: { files: string[]; needsFacts?: string[]; workspaceRoot?: string },
  interval?: number,
): Response {
  const last = report.entries.at(-1);
  return Response.json({
    ...(scope === undefined ? {} : { captureScope: scope }),
    ...(interval === undefined ? {} : { checkInInterval: interval }),
    ...(last === undefined ? {} : { last: { digest: last.digest, sequence: last.sequence } }),
    log: report.log.identity,
    outcome: 'recorded',
  });
}

test('a paired serve names its Node in its report, keeps the scope the Hub names, and captures within it', async () => {
  pairWithFakeHub();
  const home = join(scratch, 'home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, '.zshrc'), 'export A=1\n');
  hub.answer = (report) => recorded(report, { files: ['~/.zshrc'], workspaceRoot: '~/workspaces' });
  // The files the reports so far have observed, as JSON.
  const observedFiles = (): string =>
    JSON.stringify(
      hub.received
        .flatMap(({ report }) => report.entries)
        .map((entry) => entry.payload)
        .filter((payload) => JSON.stringify(payload).includes('"provider":"files"')),
    );
  const { mock, running } = await startServe();
  // The first check-in learns the scope, and a second, with a capture within it, follows at once.
  // Its entries may come in a report after the second, since the first report after a start
  // carries none (ADR-0043), so the test waits for the scoped capture itself.
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.node).toEqual({ home, platform: process.platform });
  await expect.poll(() => existsSync(agentStatePaths(state).captureScope)).toBe(true);
  await expect.poll(observedFiles, { timeout: 30_000 }).toContain('~/.zshrc');
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
  expect(JSON.parse(readFileSync(agentStatePaths(state).captureScope, 'utf8'))).toEqual({
    files: ['~/.zshrc'],
  });
}, 60_000);

test('a Node whose home folder is the root folder reports it', async () => {
  pairWithFakeHub();
  const { mock, running } = await startServe({ home: '/' });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.node).toEqual({ home: '/', platform: process.platform });
  mock.signals.raise('SIGTERM');
  await running;
});

const noRelease = { release: { build: 'source' } } as const;

test('report facts leave the Node out, with one warning, when the runtime names no absolute home folder', () => {
  const warnings: string[] = [];
  const facts = reportFacts(
    newInstanceIdentity(),
    { ...noRelease, home: '', platform: 'linux' },
    { cli: undefined },
    (message) => warnings.push(message),
  );
  expect(facts.node).toBeUndefined();
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('home folder');
  const named = reportFacts(
    newInstanceIdentity(),
    { ...noRelease, home: '/', platform: 'linux' },
    { cli: undefined },
    () => {
      throw new Error('no warning for a usable home');
    },
  );
  expect(named.node).toEqual({ home: '/', platform: 'linux' });
});

// The update call's body: the manifest for `version`, then each binary given, by name.
function updateBody(
  attempt: string,
  version: string,
  binaries: Partial<Record<'agent' | 'cli', string>>,
): { body: string; contentType: string } {
  const boundary = 'serveUpdateBoundary';
  const listed = Object.fromEntries(
    Object.entries(binaries).map(([name, bytes]) => [
      name,
      {
        sha256: new Bun.CryptoHasher('sha256').update(bytes).digest('hex'),
        size: Buffer.byteLength(bytes),
      },
    ]),
  );
  const manifest = JSON.stringify({ attempt, binaries: listed, target: 'linux-x64', version });
  const parts = [
    `Content-Disposition: form-data; name="manifest"\r\n\r\n${manifest}`,
    ...Object.entries(binaries).map(
      ([name, bytes]) =>
        `Content-Disposition: form-data; name="${name}"; filename="${name}"\r\n\r\n${bytes}`,
    ),
  ];
  return {
    body: `${parts.map((part) => `--${boundary}\r\n${part}\r\n`).join('')}--${boundary}--\r\n`,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

// A binary's `--version` script: the bytes placed there are the version it states, and the bytes
// `old` state `old`.
const states = (path: string, name: string, old: string) => () => {
  const bytes = readFileSync(path, 'utf8');
  return { stdout: `${name} v${bytes === 'old' ? old : bytes}\n` };
};

// A Node whose Agent binary and CLI sit in the scratch folder, built for `linux-x64`. Before the
// update call replaces its bytes, the Agent binary states `Package.version` and the CLI
// `cliVersion`; a placed binary's bytes are the version it states.
function nodeLayout(cliVersion = Package.version) {
  const bin = join(scratch, 'bin');
  mkdirSync(bin, { recursive: true });
  const own = join(bin, 'handspike-agent');
  const cli = join(bin, 'handspike');
  writeFileSync(own, 'old', { mode: 0o755 });
  writeFileSync(cli, 'old', { mode: 0o755 });

  return {
    cli,
    fields: {
      program: [own],
      programs: {
        [cli]: states(cli, 'handspike', cliVersion),
        [own]: states(own, 'handspike-agent', Package.version),
      },
      release: {
        build: 'distributed',
        release: {
          asset: 'handspike-agent-linux-x64',
          channel: 'stable',
          repository: 'example/handspike',
          version: Package.version,
        },
      },
    } satisfies Partial<MockFields>,
    own,
  };
}

const callUpdate = async (
  port: number,
  hubCredential: string,
  version: string,
  { body, contentType }: { body: string; contentType: string },
) =>
  fetch(`http://127.0.0.1:${port}${updatePath}`, {
    body,
    headers: {
      Authorization: authorizationHeader(hubCredential),
      'Content-Type': contentType,
      [versionHeader]: `hub/${version}`,
    },
    method: 'POST',
  });

test('an update call that stages the CLI alone puts it in place, reports its version and the attempt, and does not restart', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const layout = nodeLayout('0.0.1-old');
  const { mock, port, running } = await startServe(layout.fields);
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  expect(hub.received[0]?.report.versions.cli).toBe('0.0.1-old');
  const attempt = crypto.randomUUID();
  const response = await callUpdate(
    port,
    hubCredential,
    Package.version,
    updateBody(attempt, Package.version, { cli: Package.version }),
  );
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({ attempt, outcome: 'accepted', staged: ['cli'] });
  // A prompt report names the attempt completed and the CLI at its new version.
  await expect
    .poll(() =>
      hub.received.some(
        ({ report }) =>
          report.completedAttempts.includes(attempt as never) &&
          report.versions.cli === Package.version,
      ),
    )
    .toBe(true);
  expect(readFileSync(layout.cli, 'utf8')).toBe(Package.version);
  expect(await within(running, 200)).toBe('timed out');
  mock.signals.raise('SIGTERM');
  expect(await running).toBe(143);
});

test('a check-in that asked the old CLI before a CLI-alone placement does not overwrite the new version', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const layout = nodeLayout('0.0.1-old');
  // The CLI's second `--version` is the first check-in's capture: it reads the bytes it was
  // started with, then waits until the test lets it answer.
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  let held = false;
  const { mock, port, running } = await startServe({
    ...layout.fields,
    programs: {
      ...layout.fields.programs,
      [layout.cli]: async () => {
        calls += 1;
        const bytes = readFileSync(layout.cli, 'utf8');
        if (calls === 2) {
          held = true;
          await gate.promise;
        }
        return { stdout: `handspike v${bytes === 'old' ? '0.0.1-old' : bytes}\n` };
      },
    },
  });
  await expect.poll(() => held).toBe(true);
  const attempt = crypto.randomUUID();
  const response = await callUpdate(
    port,
    hubCredential,
    Package.version,
    updateBody(attempt, Package.version, { cli: Package.version }),
  );
  expect(response.status).toBe(202);
  await expect
    .poll(() =>
      readUpdateRecord(agentStatePaths(state).update).completed.includes(attempt as never),
    )
    .toBe(true);
  gate.resolve();
  await expect
    .poll(() =>
      hub.received.some(
        ({ report }) =>
          report.completedAttempts.includes(attempt as never) &&
          report.versions.cli === Package.version,
      ),
    )
    .toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
}, 30_000);

test('a CLI-alone placement completes on the version its own read gives, though a check-in asked the CLI after it began', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const layout = nodeLayout('0.0.1-old');
  const update = agentStatePaths(state).update;
  // The placement's read waits until a check-in's read has started, then answers first; the
  // check-in's read answers only once the placement has completed or discarded the attempt.
  const checkInAsked = Promise.withResolvers<void>();
  let placementAsked = false;
  let placementAnswered = false;
  const { mock, port, running } = await startServe({
    ...layout.fields,
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', state, '--check-in-interval', '1'],
    programs: {
      ...layout.fields.programs,
      [layout.cli]: async () => {
        const bytes = readFileSync(layout.cli, 'utf8');
        if (bytes !== 'old' && !placementAsked) {
          placementAsked = true;
          await checkInAsked.promise;
          placementAnswered = true;
        } else if (placementAsked && !placementAnswered) {
          checkInAsked.resolve();
          while (readUpdateRecord(update).expected !== undefined) {
            // oxlint-disable-next-line eslint/no-await-in-loop -- waits for the placement to settle.
            await Bun.sleep(10);
          }
        }
        return { stdout: `handspike v${bytes === 'old' ? '0.0.1-old' : bytes}\n` };
      },
    },
  });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(1);
  const attempt = crypto.randomUUID();
  const response = await callUpdate(
    port,
    hubCredential,
    Package.version,
    updateBody(attempt, Package.version, { cli: Package.version }),
  );
  expect(response.status).toBe(202);
  await expect.poll(() => readUpdateRecord(update).expected, { timeout: 10_000 }).toBeUndefined();
  expect(readUpdateRecord(update).completed).toContain(attempt);
  await expect
    .poll(() =>
      hub.received.some(
        ({ report }) =>
          report.completedAttempts.includes(attempt as never) &&
          report.versions.cli === Package.version,
      ),
    )
    .toBe(true);
  mock.signals.raise('SIGTERM');
  await running;
}, 30_000);

test('an update call that stages the Agent answers at once, lets the working operation finish, puts both binaries in place, and exits for a restart', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  const layout = nodeLayout();
  // The executor creates a private askpass directory before starting Bash.
  mkdirSync(join(scratch, 'home'));
  // Once armed, the operation's syntax check asks `bash -n`, which answers only when the test
  // lets it.
  const gate = Promise.withResolvers<void>();
  let armed = false;
  let probing = false;
  const { mock, port, running } = await startServe({
    ...layout.fields,
    programs: {
      ...layout.fields.programs,
      bash: async (call) => {
        if (armed && call.args[0] === '-n') {
          probing = true;
          await gate.promise;
        }
        return { code: 0 };
      },
    },
  });
  await expect.poll(() => hub.received.length).toBeGreaterThanOrEqual(2);
  armed = true;
  const log = hub.received[0]?.report.log.identity;
  const run = newRunIdentity();
  const pushed = await fetch(`http://127.0.0.1:${port}${runsPath}`, {
    body: JSON.stringify({
      log,
      operations: [
        {
          attended: false,
          barrier: false,
          formula: 'files.file',
          formulaVersion: 3,
          id: 'files.file:~/.profile',
          inputs: { content: 'true\n', path: '~/.profile', replaces: null, syntax: 'bash' },
          requires: [],
        },
      ],
      run,
    }),
    headers: {
      Authorization: authorizationHeader(hubCredential),
      [versionHeader]: `hub/${Package.version}`,
    },
    method: 'POST',
  });
  expect(pushed.status).toBe(202);
  await expect.poll(() => probing, { timeout: 10_000 }).toBe(true);
  expect(sentStory()).toContain('operation files.file:~/.profile working');

  const attempt = crypto.randomUUID();
  const response = await callUpdate(
    port,
    hubCredential,
    '9.9.9',
    updateBody(attempt, '9.9.9', { agent: '9.9.9', cli: '9.9.9' }),
  );
  expect(response.status).toBe(202);
  expect(await response.json()).toMatchObject({
    attempt,
    outcome: 'accepted',
    staged: ['agent', 'cli'],
  });
  // Nothing is in place while the operation works, and the Agent waits for it.
  expect(await within(running, 200)).toBe('timed out');
  expect([readFileSync(layout.own, 'utf8'), readFileSync(layout.cli, 'utf8')]).toEqual([
    'old',
    'old',
  ]);
  gate.resolve();
  // A clean exit, which every unit the Agent installs restarts.
  expect(await running).toBe(0);
  expect(mock.stderr.text).toContain('start again');
  expect([readFileSync(layout.own, 'utf8'), readFileSync(layout.cli, 'utf8')]).toEqual([
    '9.9.9',
    '9.9.9',
  ]);
  const paths = agentStatePaths(state);
  expect(readUpdateRecord(paths.update)).toEqual({
    completed: [],
    expected: { attempt, version: '9.9.9' },
  });
  // The operation that was working finished and was logged before the Agent exited.
  const reopened = openLocalLog({
    now: new Date().toISOString(),
    paths,
    platform: process.platform,
  });
  try {
    const statuses = reopened
      .readSince(0, 1000)
      .filter((entry) => entry.kind === 'operation')
      .map((entry) => (entry.payload as { status: string }).status);
    expect(statuses[0]).toBe('working');
    expect(statuses).toHaveLength(2);
  } finally {
    reopened.close();
  }
}, 60_000);

test('a refused startup inventory leaves reports working, a new scope and a requested refresh each publish a new inspection', async () => {
  const hubCredential = newCredential('hub');
  pairWithFakeHub(hubCredential);
  hub.answer = (report) => recorded(report, { files: [], needsFacts: ['program:example'] });
  const stdout = [
    'inventory',
    'Linux',
    '6.1',
    'x86_64',
    'CPU',
    '4',
    '8000000',
    'user',
    'user staff',
    'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/disk 1024 64 960 7% /',
    'git',
    'no',
    'xcode-tools',
    'no',
    'homebrew',
    'no',
    'path',
    '/bin/example',
    'end',
    '',
  ].join('\0');
  const { mock, port } = await startServe({
    programs: { '/bin/sh': () => ({ code: 0, stdout }) },
  });
  await expect.poll(() => hub.inventories.length).toBe(2);
  expect(mock.stderr.text).toContain('could not publish');
  expect(hub.inventories[0]?.inventory?.facts['program:example']).toBeUndefined();
  expect(hub.inventories[1]?.inventory?.facts['program:example']).toEqual({ status: 'yes' });
  expect(hub.received.length).toBeGreaterThanOrEqual(2);
  expect(JSON.stringify(hub.received)).not.toContain('/bin/example');
  const response = await fetch(`http://127.0.0.1:${port}${inventoryPath}`, {
    headers: {
      Authorization: authorizationHeader(hubCredential),
      [versionHeader]: `hub/${Package.version}`,
    },
    method: 'POST',
  });
  expect(response.status).toBe(204);
  expect(response.headers.get(inventorySequenceHeader)).toBe('3');
  expect(hub.inventories.map(({ sequence }) => sequence)).toEqual([1, 2, 3]);
});
