import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';

import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import { hubClient } from '@handspike/api/hub-client.js';
import { nodeIdentitySchema } from '@handspike/api/identity.js';
import { approvalProof, newPairingCode, pairingSignature } from '@handspike/api/pairing.js';
import type { PairingCode } from '@handspike/api/pairing.js';
import {
  connectionPath,
  pairingAnchorPath,
  pairingRequestsPath,
  statePath,
  statusPath,
} from '@handspike/api/paths.js';
import { versionHeader } from '@handspike/api/version.js';
// The Hub's own modules are imported here alone: this test proves the Agent and the Hub fit
// together, so it serves a real Hub (AGENTS.md). Nothing the Agent runs imports them.
import { hub } from '@handspike/hub/src/application.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { hubCredentials } from '@handspike/hub/src/database/hub-credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { statusOfAgent } from '@handspike/hub/src/runs/agent-client.js';
import { agentLinks } from '@handspike/hub/src/runs/links.js';
import { storedTrustAnchor } from '@handspike/hub/src/store/trust-anchor.js';
import {
  defaultCliCredentialPath,
  readCliCredentialFile,
} from '@handspike/service/cli-credential.js';
import { hubConnections } from '@handspike/service/hub-connections.js';
import type { ConnectionData } from '@handspike/service/hub-connections.js';
import { issueServingCertificate } from '@handspike/service/hub-identity.js';
import { anchorSha256, verifiedHub } from '@handspike/service/verified-hub.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test';

import Package from '../../package.json' with { type: 'json' };
import { agent } from '../application.js';
import { otherAnchor, serveStandInHub } from '../stand-in-hub.js';
import { pairingOf, readCredentials } from '../state/credentials.js';
import { agentStatePaths } from '../state/folder.js';
import { readPairingRequestFile } from '../state/pairing-request.js';

// The pairing of ADR-0053 with the real programs running together: the Hub's `serve` over TLS on
// the loopback with a scratch database and the real openssl, the Agent's `pair` and `serve`, each
// Agent with a state folder and a home of its own, and the Hub's own commands as an operator runs
// them. The test plays the operator, who reads the pairing code from what the Agent shows.
//
// The Hub checks each Agent connection every 15 seconds, and `serve` takes no setting to shorten
// that, so the two tests that prove a connection closes by the next check wait for it.

const uid = process.getuid?.() ?? 0;
const nodeA = nodeIdentitySchema.parse('node-a');
const minute = 60 * 1000;
// How long a test waits for the Hub's next check of an Agent connection: its 15 seconds, and a margin.
const nextCheckMs = 18_000;

let scratch = '';
let database = '';
let fleet = '';

beforeEach(() => {
  scratch = makeScratchDirectory('agent-pair-round-trip');
  database = join(scratch, 'hub', 'hub.db');
  fleet = join(scratch, 'fleet');
  mkdirSync(join(fleet, 'fleet', 'hosts'), { recursive: true });
});

type Mock = ReturnType<typeof mockProcess>;

// A program left running: the Hub's or an Agent's `serve`, or a `pair` that waits.
type Running = {
  readonly mock: Mock;
  readonly running: Promise<number>;
  readonly stop: (signal?: 'SIGTERM' | 'SIGINT') => Promise<number>;
};

// Every program a test left running, which teardown stops, Agents before the Hub.
let left: Running[] = [];

afterEach(async () => {
  const stopping = left.toReversed();
  left = [];
  for (const each of stopping) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each stops before the one started before it.
    await each.stop().catch(() => undefined);
  }
  vi.useRealTimers();
});

function leaveRunning(run: Promise<number>, mock: Mock): Running {
  let stopped = false;
  const handle: Running = {
    mock,
    running: run,
    stop: async (signal = 'SIGTERM') => {
      if (!stopped) {
        stopped = true;
        mock.signals.raise(signal);
      }
      return run;
    },
  };
  left.push(handle);
  return handle;
}

type ServingHub = Running & { readonly origin: string; readonly port: number };

/** Starts the Hub's `serve` on the test's database, on `port` when given, and waits until it listens. */
async function startHub(port = 0): Promise<ServingHub> {
  const mock = mockProcess({
    argv: ['serve', '--listen', `127.0.0.1:${port}`, '--database', database],
    env: {},
    programs: { openssl: async (call) => runOpenssl(call.args, call.input) },
  });
  const handle = leaveRunning(hub.run({ process: mock }), mock);
  await expect
    .poll(() => mock.stderr.text, { timeout: 10_000 })
    .toMatch(/Listening on 127\.0\.0\.1:\d+/u);
  const listened = Number(/Listening on 127\.0\.0\.1:(\d+)/u.exec(mock.stderr.text)?.[1]);
  return { ...handle, origin: `https://127.0.0.1:${listened}`, port: listened };
}

/** Runs one of the Hub's own commands on the test's database, as an operator on the Hub's machine. */
async function hubCommand(argv: readonly string[]) {
  const mock = mockProcess({ argv: [...argv, '--database', database], env: {} });
  return { code: await hub.run({ process: mock }), mock };
}

const approve = async (code: string, extra: readonly string[] = []) =>
  hubCommand(['node', 'approve', 'node-a', '--code', code, ...extra]);

type ListedNode = { node: string; state: string; pendingRequest: boolean; lastReportAt: string };

/** What `node list` shows for node-a, or `undefined` when it lists no such identity. */
async function listed(): Promise<ListedNode | undefined> {
  const { code, mock } = await hubCommand(['node', 'list', '--fleet', fleet]);
  expect(code).toBe(0);
  return (JSON.parse(mock.stdout.text) as ListedNode[]).find((row) => row.node === 'node-a');
}

/** The pending pairing requests `node requests` lists. */
async function pendingRequests(): Promise<{ number: number; node: string; held: string }[]> {
  const { code, mock } = await hubCommand(['node', 'requests']);
  expect(code).toBe(0);
  return JSON.parse(mock.stdout.text) as { number: number; node: string; held: string }[];
}

// Reads the Hub's database in a connection of the test's own.
function withDatabase<T>(read: (opened: ReturnType<typeof openDatabase>) => T): T {
  const opened = openDatabase(database);
  try {
    return read(opened);
  } finally {
    opened.close();
  }
}

const hubAnchor = (): string =>
  withDatabase((opened) => storedTrustAnchor(opened)?.certificate ?? '');

/** The latest Agent connection the Hub recorded for node-a. */
const latestConnection = () =>
  withDatabase((opened) =>
    opened
      .query<{ ready: number; closed: number }, []>(
        `SELECT ready_at IS NOT NULL AS ready, closed_at IS NOT NULL AS closed
         FROM agent_connection WHERE node = 'node-a' ORDER BY opened DESC LIMIT 1`,
      )
      .get(),
  );

/** An Agent's machine: its state folder and the managed account's home. */
type AgentMachine = { readonly state: string; readonly home: string };

function machine(name = 'agent-a'): AgentMachine {
  return { home: join(scratch, name, 'home'), state: join(scratch, name, 'state') };
}

const pairProcess = (side: AgentMachine, origin: string, extra: readonly string[] = []) =>
  mockProcess({
    argv: ['pair', '--hub', origin, '--node', 'node-a', '--state', side.state, ...extra],
    env: { HOME: side.home },
    platform: process.platform,
    uid,
  });

/** Runs the Agent's `pair` to its end. */
async function pair(side: AgentMachine, origin: string, extra: readonly string[] = []) {
  const mock = pairProcess(side, origin, extra);
  return { code: await agent.run({ process: mock }), mock };
}

/** Sends a pairing request with `pair --no-wait`, and gives the pairing code it shows. */
async function requestPairing(side: AgentMachine, origin: string): Promise<string> {
  const { code, mock } = await pair(side, origin, ['--no-wait']);
  expect(code).toBe(0);
  const result = JSON.parse(mock.stdout.text) as { state: string; code: string };
  expect(result.state).toBe('pending');
  return result.code;
}

/** Pairs `side` through the whole exchange: a pairing request, its approval, and `pair` again. */
async function pairFully(side: AgentMachine, origin: string): Promise<string> {
  const code = await requestPairing(side, origin);
  expect((await approve(code)).code).toBe(0);
  expect((await pair(side, origin)).code).toBe(0);
  return code;
}

/** The credentials an Agent made for its pairing request, read from its pairing request file. */
function requestedCredentials(side: AgentMachine) {
  const file = readPairingRequestFile(agentStatePaths(side.state).pairingRequest, process.platform);
  if (file === undefined) {
    throw new Error('The Agent keeps no pairing request file.');
  }
  return { agentCredential: file.agentCredential, cliCredential: file.cliCredential };
}

/** The credentials a finished pairing wrote: the Agent's in its store, the CLI's in its file. */
function pairedCredentials(side: AgentMachine) {
  const agentCredential = pairingOf(
    readCredentials(agentStatePaths(side.state).credentials),
  )?.agentCredential;
  const cliCredential = readCliCredentialFile(
    defaultCliCredentialPath({ HOME: side.home }),
  )?.credential;
  if (agentCredential === undefined || cliCredential === undefined) {
    throw new Error('The Agent holds no pairing.');
  }
  return { agentCredential, cliCredential };
}

type Credentials = ReturnType<typeof pairedCredentials>;

// Calls the Hub's status with `credential`, presented as `program`, verifying the Hub by its anchor.
async function hubStatus(origin: string, credential: string, program: 'agent' | 'cli') {
  return verifiedHub(origin, hubAnchor()).fetch(`${origin}${statusPath}`, {
    headers: {
      Authorization: authorizationHeader(credential),
      [versionHeader]: `${program}/${Package.version}`,
    },
  });
}

/** Expects the Hub to accept both credentials of a pairing as node-a's. */
async function expectAccepted(origin: string, { agentCredential, cliCredential }: Credentials) {
  for (const [credential, program] of [
    [agentCredential, 'agent'],
    [cliCredential, 'cli'],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- two calls, read one after the other.
    const answer = await hubStatus(origin, credential, program);
    expect(answer.status).toBe(200);
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
    expect(await answer.json()).toMatchObject({ caller: { kind: program, node: 'node-a' } });
  }
}

/** Expects the Hub to refuse both credentials with the fixed 401 (ADR-0053, carrying ADR-0042). */
async function expectRefused(origin: string, { agentCredential, cliCredential }: Credentials) {
  for (const [credential, program] of [
    [agentCredential, 'agent'],
    [cliCredential, 'cli'],
  ] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- two calls, read one after the other.
    const answer = await hubStatus(origin, credential, program);
    expect(answer.status).toBe(401);
    expect(answer.headers.get('WWW-Authenticate')).toBe('Bearer');
    // oxlint-disable-next-line eslint/no-await-in-loop -- as above.
    expect(await answer.json()).toEqual({ code: 'unauthenticated' });
  }
}

type ServingAgent = Running & { readonly port: number };

/** Starts the Agent's `serve` on `side`, checking in every second, and waits until it listens. */
async function startAgent(side: AgentMachine): Promise<ServingAgent> {
  const mock = mockProcess({
    argv: ['serve', '--listen', '127.0.0.1:0', '--state', side.state, '--check-in-interval', '1'],
    env: { HOME: side.home },
    platform: process.platform,
    uid,
  });
  const handle = leaveRunning(agent.run({ process: mock }), mock);
  await expect.poll(() => mock.stderr.text).toMatch(/Listening on 127\.0\.0\.1:\d+/u);
  const port = Number(/Listening on 127\.0\.0\.1:(\d+)/u.exec(mock.stderr.text)?.[1]);
  return { ...handle, port };
}

/** Waits until `node list` shows node-a in `state`. */
async function untilListed(state: string, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await listed())?.state, { interval: 50, timeout }).toBe(state);
}

/**
 * Posts a pairing request for node-a signed with `code` and credentials of its own, as a party
 * that read the code would, and gives those credentials.
 */
async function postWithCode(origin: string, code: string): Promise<Credentials> {
  const agentCredential = newCredential('agent');
  const cliCredential = newCredential('cli');
  const signed = {
    agentCredentialSha256: credentialHash(agentCredential),
    anchorSha256: anchorSha256(hubAnchor()),
    cliCredentialSha256: credentialHash(cliCredential),
    node: nodeA,
  };
  const answer = await verifiedHub(origin, hubAnchor()).fetch(`${origin}${pairingRequestsPath}`, {
    body: JSON.stringify({
      agent_credential_sha256: signed.agentCredentialSha256,
      cli_credential_sha256: signed.cliCredentialSha256,
      node: nodeA,
      signature: pairingSignature(code as PairingCode, signed),
    }),
    headers: { 'Content-Type': 'application/json', [versionHeader]: `agent/${Package.version}` },
    method: 'POST',
  });
  expect(answer.status).toBe(200);
  expect(await answer.json()).toMatchObject({ state: 'pending' });
  return { agentCredential, cliCredential };
}

// What a run wrote to standard output and standard error.
const outputsOf = (mock: Mock): string[] => [mock.stdout.text, mock.stderr.text];

/** Moves the clock of this process, and so the Hub's, forward by `ms` from now on. */
function moveClock(ms: number): void {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'] });
  vi.setSystemTime(Date.now() + ms);
}

/** Starts `pair` without --no-wait, and waits until it shows the pairing code in its note. */
async function pairWaiting(side: AgentMachine, origin: string) {
  const mock = pairProcess(side, origin);
  const handle = leaveRunning(agent.run({ process: mock }), mock);
  await expect.poll(() => mock.stderr.text).toContain('Pairing code for node-a');
  const code = /Pairing code for node-a: (\S+)\./u.exec(mock.stderr.text)?.[1] ?? '';
  return { ...handle, code };
}

test('an Agent whose code an operator approves is paired: each side accepts the other, and not before', async () => {
  const served = await startHub();
  const side = machine();
  const code = await requestPairing(side, served.origin);
  await expectRefused(served.origin, requestedCredentials(side));

  const approved = await approve(code);
  expect(approved.code).toBe(0);
  expect(approved.mock.stderr.text).toContain('Approved the pairing request of node-a');
  const finished = await pair(side, served.origin);
  expect(finished.code).toBe(0);
  expect(JSON.parse(finished.mock.stdout.text)).toMatchObject({ node: 'node-a', state: 'paired' });
  await expectAccepted(served.origin, pairedCredentials(side));

  // The Agent takes the pairing at its next start, and then accepts the Hub's credential: the
  // Hub's status call over the Agent connection answers. The serving Hub makes that call only for
  // its own work, so the test stops it and makes the call over the Hub's connections on its port.
  await startAgent(side);
  await served.stop();
  const connections = await hubConnectionsOn(served.port);
  try {
    await expect.poll(() => connections.links.openForCalls(nodeA), { timeout: 20_000 }).toBe(true);
    expect(await statusOfAgent({ calls: connections.links, node: nodeA })).toMatchObject({
      node: 'node-a',
      program: 'agent',
      version: Package.version,
    });
  } finally {
    await connections.stop();
  }
  // A Hub presenting another Hub credential is refused at its hello, and gets no answer.
  const stranger = await hubConnectionsOn(served.port, newCredential('hub'));
  try {
    await expect.poll(() => stranger.links.refusedHello(nodeA), { timeout: 20_000 }).toBe(true);
    expect(await statusOfAgent({ calls: stranger.links, node: nodeA })).toBeUndefined();
  } finally {
    await stranger.stop();
  }
});

// The time as the Hub records it.
const now = (): string => new Date().toISOString();

/**
 * Serves the Hub's Agent connections on `port`, over the Hub's own database and trust anchor, as
 * `serve` builds them, so the test can make the calls the serving Hub makes. Each connection
 * presents the Node's Hub credential in its hello, or `hubCredential` when given.
 */
async function hubConnectionsOn(port: number, hubCredential?: string) {
  const opened = openDatabase(database);
  const anchor = storedTrustAnchor(opened);
  if (anchor === undefined) {
    opened.close();
    throw new Error('The Hub holds no trust anchor.');
  }
  const certificate = await issueServingCertificate({
    anchor,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: mkdtempSync(join(scratch, 'certificate-')),
  });
  const links =
    hubCredential === undefined
      ? agentLinks({ database: opened, now, version: Package.version })
      : hubConnections({ hubCredential: () => hubCredential, version: Package.version });
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(opened)),
    readiness: () => undefined,
    recordReport: reportRecorder(opened, now),
    version: Package.version,
  });
  const server = Bun.serve<ConnectionData>({
    fetch: (request, listener) =>
      app.fetch(request, {
        upgrade: (raw: Request, data: ConnectionData) => listener.upgrade(raw, { data }),
      }),
    hostname: '127.0.0.1',
    port,
    tls: { cert: certificate.cert, key: certificate.key },
    websocket: links.websocket,
  });
  return {
    links,
    stop: async () => {
      await server.stop(true);
      opened.close();
    },
  };
}

test('a wrong code approves nothing and leaves the pairing request pending', async () => {
  const served = await startHub();
  const side = machine();
  const code = await requestPairing(side, served.origin);

  const wrong = await approve(newPairingCode());
  expect(wrong.code).toBe(65);
  expect(wrong.mock.stderr.text).toContain('No pairing request the Hub holds for node-a');
  expect(await pendingRequests()).toMatchObject([{ held: 'nothing', node: 'node-a' }]);
  await expectRefused(served.origin, requestedCredentials(side));
  // The Agent still holds the same pending pairing request, which the right code then approves.
  expect(await requestPairing(side, served.origin)).toBe(code);
  expect((await approve(code)).code).toBe(0);
});

test('an expired pairing request approves nothing, and its code is spent for a later pairing request too', async () => {
  const served = await startHub();
  const side = machine();
  const code = await requestPairing(side, served.origin);
  moveClock(16 * minute);

  const late = await approve(code);
  expect(late.code).toBe(65);
  expect(late.mock.stderr.text).toContain('has ended');
  const ended = await pair(side, served.origin);
  expect(ended.code).toBe(75);
  expect(ended.mock.stderr.text).toContain('The pairing request expired');
  expect(existsSync(agentStatePaths(side.state).pairingRequest)).toBe(false);

  // A second pairing request made with the same code is held, and approval refuses it.
  const forged = await postWithCode(served.origin, code);
  const again = await approve(code);
  expect(again.code).toBe(65);
  expect(again.mock.stderr.text).toContain('it is spent');
  await expectRefused(served.origin, forged);
  expect(await listed()).toMatchObject({ pendingRequest: true, state: 'pending' });
});

test('a refused pairing request approves nothing, and the waiting pair says so and removes its file', async () => {
  const served = await startHub();
  const side = machine();
  const waiting = await pairWaiting(side, served.origin);
  const credentials = requestedCredentials(side);
  const [request] = await pendingRequests();

  const refused = await hubCommand(['node', 'refuse', String(request?.number)]);
  expect(refused.code).toBe(0);
  expect(await waiting.running).toBe(75);
  expect(waiting.mock.stderr.text).toContain('An operator refused the pairing request on the Hub');
  expect(existsSync(agentStatePaths(side.state).pairingRequest)).toBe(false);
  await expectRefused(served.origin, credentials);
  expect((await approve(waiting.code)).code).toBe(65);
  expect(await listed()).toBeUndefined();
});

test('a code given a second time approves nothing, even for a new pairing request made with it', async () => {
  const served = await startHub();
  const side = machine();
  const code = await pairFully(side, served.origin);
  const forged = await postWithCode(served.origin, code);

  const again = await approve(code, ['--replace']);
  expect(again.code).toBe(65);
  expect(again.mock.stderr.text).toContain('given to the Hub before');
  await expectRefused(served.origin, forged);
  await expectAccepted(served.origin, pairedCredentials(side));
  expect(await listed()).toMatchObject({ pendingRequest: true, state: 'paired' });
});

test(
  'a pairing request naming a paired Node leaves it working until approved with --replace, which ends its pairing',
  async () => {
    const served = await startHub();
    const earlier = machine('agent-a');
    await pairFully(earlier, served.origin);
    const credentials = pairedCredentials(earlier);
    await startAgent(earlier);
    await untilListed('ready');
    const stillWorking = async (pending: boolean) => {
      await expectAccepted(served.origin, credentials);
      expect(latestConnection()).toEqual({ closed: 0, ready: 1 });
      expect(await listed()).toMatchObject({ pendingRequest: pending, state: 'ready' });
    };

    const rebuilt = machine('agent-b');
    const first = await requestPairing(rebuilt, served.origin);
    await stillWorking(true);

    const unasked = await approve(first);
    expect(unasked.code).toBe(65);
    expect(unasked.mock.stderr.text).toContain('node-a is paired');
    await stillWorking(true);

    const [request] = await pendingRequests();
    expect(request).toMatchObject({ held: 'pairing', node: 'node-a' });
    expect((await hubCommand(['node', 'refuse', String(request?.number)])).code).toBe(0);
    await stillWorking(false);
    expect((await pair(rebuilt, served.origin)).code).toBe(75);

    await requestPairing(rebuilt, served.origin);
    moveClock(16 * minute);
    await stillWorking(false);
    expect((await pair(rebuilt, served.origin, ['--no-wait'])).code).toBe(75);

    const last = await requestPairing(rebuilt, served.origin);
    const replaced = await approve(last, ['--replace']);
    expect(replaced.code).toBe(0);
    expect(replaced.mock.stderr.text).toContain('earlier credentials no longer work');
    await expectRefused(served.origin, credentials);
    expect((await pair(rebuilt, served.origin)).code).toBe(0);
    await expectAccepted(served.origin, pairedCredentials(rebuilt));
    await expect
      .poll(() => latestConnection()?.closed, { interval: 100, timeout: nextCheckMs })
      .toBe(1);
  },
  nextCheckMs + 15_000,
);

test('a paired Agent that serves reports over TLS and reaches ready, and node list follows each step', async () => {
  const served = await startHub();
  const side = machine();
  const code = await requestPairing(side, served.origin);
  expect(await listed()).toMatchObject({ pendingRequest: true, state: 'pending' });
  expect((await approve(code)).code).toBe(0);
  expect(await listed()).toMatchObject({
    lastReportAt: null,
    pendingRequest: false,
    state: 'paired',
  });
  expect((await pair(side, served.origin)).code).toBe(0);

  const serving = await startAgent(side);
  // Every state node list shows from the Agent's start until it is ready, each once. The Agent
  // opens its connection as it starts, before its first capture ends. A connection that is ready
  // before the first report leaves the pairing paired, so the report then makes it ready at once.
  const seen: string[] = ['paired'];
  await expect
    .poll(
      async () => {
        const state = (await listed())?.state ?? 'unlisted';
        if (seen.at(-1) !== state) {
          seen.push(state);
        }
        return state;
      },
      { interval: 20, timeout: 10_000 },
    )
    .toBe('ready');
  expect(['paired reported ready', 'paired ready']).toContain(seen.join(' '));
  await expect.poll(async () => (await listed())?.lastReportAt).not.toBeNull();

  // Once its connection closes, the Node shows the report it made under this pairing.
  expect(await serving.stop()).toBe(143);
  expect(await listed()).toMatchObject({ state: 'reported' });
});

test('a paired Agent whose connection is ready before it reports is listed paired until it reports', async () => {
  const served = await startHub();
  const side = machine();
  await pairFully(side, served.origin);
  // The Agent's connection, opened with its own credential and answering the probe, with no report.
  const socket = new WebSocket(`wss://127.0.0.1:${served.port}${connectionPath}`, {
    headers: {
      Authorization: authorizationHeader(pairedCredentials(side).agentCredential),
      [versionHeader]: `agent/${Package.version}`,
    },
    tls: verifiedHub(served.origin, hubAnchor()).tls,
  });
  socket.addEventListener('message', (event) => {
    const text = String(event.data);
    if (text.startsWith('probe ')) {
      socket.send(`reply ${text.slice(6)}`);
    }
  });
  try {
    await expect.poll(() => latestConnection()?.ready).toBe(1);
    expect(await listed()).toMatchObject({ lastReportAt: null, state: 'paired' });
  } finally {
    socket.close();
  }
});

test('stopping and starting the Hub, then the Agent, needs no new pairing: the Agent reports and is ready again', async () => {
  const first = await startHub();
  const side = machine();
  await pairFully(side, first.origin);
  const serving = await startAgent(side);
  await untilListed('ready');

  expect(await first.stop()).toBe(143);
  expect(await listed()).toMatchObject({ state: 'reported' });
  const stoppedAt = Date.now();
  const second = await startHub(first.port);
  await untilListed('ready');
  await expect
    .poll(async () => Date.parse((await listed())?.lastReportAt ?? ''), { timeout: 10_000 })
    .toBeGreaterThan(stoppedAt);

  expect(await serving.stop()).toBe(143);
  expect(await listed()).toMatchObject({ state: 'reported' });
  const agentStoppedAt = Date.now();
  await startAgent(side);
  await untilListed('ready');
  await expect
    .poll(async () => Date.parse((await listed())?.lastReportAt ?? ''), { timeout: 10_000 })
    .toBeGreaterThan(agentStoppedAt);
  expect(await pendingRequests()).toEqual([]);
  expect(existsSync(agentStatePaths(side.state).pairingRequest)).toBe(false);
  await expectAccepted(second.origin, pairedCredentials(side));
}, 30_000);

test(
  'node revoke refuses the Node’s credentials at once and closes its Agent connection by the next check',
  async () => {
    const served = await startHub();
    const side = machine();
    await pairFully(side, served.origin);
    await startAgent(side);
    await untilListed('ready');

    const revoked = await hubCommand(['node', 'revoke', 'node-a']);
    expect(revoked.code).toBe(0);
    await expectRefused(served.origin, pairedCredentials(side));
    expect(await listed()).toMatchObject({ state: 'revoked' });
    await expect
      .poll(() => latestConnection()?.closed, { interval: 100, timeout: nextCheckMs })
      .toBe(1);
  },
  nextCheckMs + 10_000,
);

test('a pair stopped while it waits finishes after the approval when run again, with no new code', async () => {
  const served = await startHub();
  const side = machine();
  const waiting = await pairWaiting(side, served.origin);
  expect(await waiting.stop('SIGINT')).toBe(130);
  const requested = requestedCredentials(side);

  expect((await approve(waiting.code)).code).toBe(0);
  const finished = await pair(side, served.origin);
  expect(finished.code).toBe(0);
  expect(finished.mock.stderr.text).not.toContain('Pairing code');
  expect(pairedCredentials(side)).toEqual(requested);
  await expectAccepted(served.origin, requested);
  expect(await pendingRequests()).toEqual([]);
});

test('an Agent pointed at a stand-in that serves another anchor and answers approved stays unpaired', async () => {
  const served = await startHub();
  const realHub = verifiedHub(served.origin, hubAnchor());
  // A party between the Agent and the Hub: it shows its own anchor, relays the pairing request to
  // the real Hub, and answers every read as approved, with a proof it cannot make without the code.
  const stranger = await otherAnchor();
  const standIn = await serveStandInHub({
    anchor: stranger,
    handle: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === pairingAnchorPath) {
        return Response.json({ anchor: stranger.certificate });
      }
      if (pathname === pairingRequestsPath && request.method === 'POST') {
        const relayed = await realHub.fetch(`${served.origin}${pairingRequestsPath}`, {
          body: await request.text(),
          headers: request.headers,
          method: 'POST',
        });
        return new Response(await relayed.text(), { status: relayed.status });
      }
      const hubCredentialSha256 = credentialHash(newCredential('hub'));
      return Response.json({
        hub_credential_sha256: hubCredentialSha256,
        proof: approvalProof(newPairingCode(), { hubCredentialSha256, signature: 'f'.repeat(64) }),
        state: 'approved',
      });
    },
  });
  const side = machine();
  const code = await requestPairing(side, standIn.origin);
  expect(await pendingRequests()).toMatchObject([{ node: 'node-a' }]);

  // The operator gives the code to the real Hub, which finds no pairing request it signs.
  expect((await approve(code)).code).toBe(65);
  const answered = await pair(side, standIn.origin);
  expect(answered.code).toBe(76);
  expect(answered.mock.stderr.text).toContain('a proof the pairing code does not make');
  expect(pairingOf(readCredentials(agentStatePaths(side.state).credentials))).toBeUndefined();
  expect(readCliCredentialFile(defaultCliCredentialPath({ HOME: side.home }))).toBeUndefined();
  expect(await listed()).toMatchObject({ state: 'pending' });
  await standIn.stop();
});

test('the CLI’s client, opened from the credential file pair wrote, reads state from the Hub over TLS', async () => {
  const served = await startHub();
  const side = machine();
  await pairFully(side, served.origin);
  // As the CLI opens its session (`apps/handspike/src/hub/open-session.ts`).
  const file = readCliCredentialFile(defaultCliCredentialPath({ HOME: side.home }));
  expect(file).toMatchObject({ hub_origin: served.origin, node: 'node-a' });
  const client = hubClient({
    credential: file?.credential ?? '',
    fetch: verifiedHub(file?.hub_origin ?? '', file?.hub_anchor ?? '').fetch,
    origin: file?.hub_origin ?? '',
    version: Package.version,
  });
  expect(await client.state()).toMatchObject({ lastReport: null, node: 'node-a' });
  // The same request to the Hub without its anchor is refused before the credential leaves.
  await expect(fetch(`${served.origin}${statePath}`)).rejects.toThrow();
});

test('no credential and no pairing code rests in the Hub’s database, any log, or any output', async () => {
  const served = await startHub();
  const side = machine();
  const waiting = await pairWaiting(side, served.origin);
  const approved = await approve(waiting.code);
  expect(approved.code).toBe(0);
  expect(await waiting.running).toBe(0);
  const serving = await startAgent(side);
  await untilListed('ready');
  await expect.poll(async () => (await listed())?.lastReportAt).not.toBeNull();
  const operator = [
    await hubCommand(['node', 'list', '--fleet', fleet]),
    await hubCommand(['node', 'requests']),
  ];
  const credentials = pairedCredentials(side);
  const hubCredential = withDatabase((opened) => hubCredentials(opened).get(nodeA)) ?? '';
  expect(hubCredential).toMatch(/^hs_hub_/u);
  expect(await serving.stop()).toBe(143);
  expect(await served.stop()).toBe(143);

  const code = waiting.code;
  const codeForms = [code, code.replaceAll('-', ''), code.toLowerCase()];
  const secrets = [credentials.agentCredential, credentials.cliCredential, hubCredential];
  const quiet = [served.mock, serving.mock, approved.mock, ...operator.map((each) => each.mock)];
  for (const secret of [...secrets, ...codeForms]) {
    expect(scanFolder(join(scratch, 'hub'), secret).holding).toEqual([]);
    expect(textsHolding(quiet.flatMap(outputsOf), secret)).toEqual([]);
    expect(textsHolding([waiting.mock.stdout.text], secret)).toEqual([]);
  }
  // The code is in pair's note alone, once; no credential is in what pair said.
  expect(textsHolding(waiting.mock.stderr.text.split('\n'), code)).toHaveLength(1);
  for (const secret of secrets) {
    expect(textsHolding([waiting.mock.stderr.text], secret)).toEqual([]);
  }
  // The state-shift log and the rest of the state folder hold no code and no credential but the
  // Agent's own, in its credential store; the CLI's credential is in its file alone.
  for (const form of codeForms) {
    expect(scanFolder(side.state, form).holding).toEqual([]);
  }
  expect(scanFolder(side.state, credentials.agentCredential).holding).toEqual(['credentials.json']);
  expect(scanFolder(side.state, credentials.cliCredential).holding).toEqual([]);
  expect(scanFolder(side.state, hubCredential).holding).toEqual([]);
  expect(scanFolder(side.state, '').scanned).toContain(join('log', 'agent.db'));
  expect(scanFolder(side.home, credentials.cliCredential).holding).toEqual([
    join('.local', 'state', 'handspike', 'credential.json'),
  ]);
});
