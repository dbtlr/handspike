import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { CredentialHash } from '@handspike/api/credential.js';
import { credentialHash, newCredential } from '@handspike/api/credential.js';
import {
  logIdentitySchema,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { InstanceIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { pushLockFolder } from '@handspike/hub/src/apply/push-lock.js';
import { authenticateWith, nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { updateStore } from '@handspike/hub/src/database/updates.js';
import { hubApp } from '@handspike/hub/src/http/app.js';
import { afterOpenForCalls, agentLinks } from '@handspike/hub/src/runs/links.js';
import { runPusher } from '@handspike/hub/src/runs/push.js';
import { hubBuilds } from '@handspike/hub/src/update/builds.js';
import { updateRunner } from '@handspike/hub/src/update/runner.js';
import { updateScheduler } from '@handspike/hub/src/update/schedule.js';
import type { UpdateScheduler } from '@handspike/hub/src/update/schedule.js';
import { connectAgent } from '@handspike/service/agent-connection.js';
import type { ConnectionData } from '@handspike/service/hub-connections.js';
import { issueServingCertificate, makeTrustAnchor } from '@handspike/service/hub-identity.js';
import type { TrustAnchor } from '@handspike/service/hub-identity.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { runOpenssl } from '@handspike/testing/openssl.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { agentCalls } from '../connection/calls.js';
import { sendReport } from '../report/hub-client.js';
import type { ReportOutcome } from '../report/hub-client.js';
import { pairOnHub, until } from '../runs/round-trip-fixture.js';
import { agentStatePaths } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { readUpdateRecord, settleAtStart } from '../state/update-record.js';
import { hubDownload } from './download.js';
import { startUpdater } from './updater.js';
import type { Updater } from './updater.js';

// The Hub's update steps against the real Agent, end to end: the
// Hub's real Agent connections, its build download served over TLS under a trust anchor of its own,
// and its real update runner; the Agent's real connection, its calls and its Updater on a real
// state folder, which downloads its binaries from the Hub, and its reports sent to the Hub over
// HTTPS. The binaries are text that names their version, and a restart is a new Updater and
// connection over the same state folder, as the service manager's start would be.

const node = nodeIdentitySchema.parse('node-a');
const hubVersion = '0.5.2';
const target = 'linux-x64';
const log = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
const now = (): string => new Date().toISOString();

let scratch = '';
let paths: AgentStatePaths;
let agentPath = '';
let cliPath = '';
// What each test opened, closed in reverse when it ends.
let closers: (() => Promise<void> | void)[] = [];

// The Hub's trust anchor, made once for the file, since openssl takes a moment.
let anchor: Promise<TrustAnchor> | undefined;

// The version a binary names: each one here is the text `<program> <version>`.
const versionIn = (path: string): string | undefined => readFileSync(path, 'utf8').split(' ')[1];

beforeEach(() => {
  scratch = makeScratchDirectory('update-hub-round-trip');
  paths = agentStatePaths(join(scratch, 'state'));
  mkdirSync(paths.incoming, { recursive: true });
  mkdirSync(paths.staged, { recursive: true });
  mkdirSync(join(scratch, 'bin'));
  agentPath = join(scratch, 'bin', 'handspike-agent');
  cliPath = join(scratch, 'bin', 'handspike');
  mkdirSync(join(scratch, 'builds', hubVersion), { recursive: true });
  writeFileSync(
    join(scratch, 'builds', hubVersion, `handspike-agent-${target}`),
    `agent ${hubVersion}`,
  );
  writeFileSync(join(scratch, 'builds', hubVersion, `handspike-${target}`), `cli ${hubVersion}`);
});

afterEach(async () => {
  const closing = closers.toReversed();
  closers = [];
  for (const close of closing) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each closes after what was opened later.
    await close();
  }
});

type RoundTripOptions = {
  /** The hash of the Hub credential the Agent accepts; the pairing's unless a test refuses it. */
  readonly hubCredentialHash?: CredentialHash;
  /** How long step 1 waits for a connection open for calls. */
  readonly connectionWaitMs?: number;
  /**
   * The Hub starts the steps for a Node once its connection is open for calls and after each report,
   * as `serve` does; otherwise only the test starts them.
   */
  readonly bringOnOpen?: boolean;
  /** The Agent starts at once; otherwise the test starts it. */
  readonly started?: boolean;
  /** Whether the build an update placed starts; otherwise the Agent stays down until the test starts it. */
  readonly newBuildStarts?: boolean;
  /** The bound of step 1. */
  readonly updateCallBoundMs?: number;
};

/**
 * The Hub and the Agent, paired, the Agent started once at the versions its binaries name unless
 * `started` is false. What the Agent's connection served, and what each report got, are kept.
 */
async function roundTrip({
  bringOnOpen = false,
  connectionWaitMs = 5000,
  hubCredentialHash,
  newBuildStarts = true,
  started = true,
  updateCallBoundMs = 10_000,
}: RoundTripOptions = {}) {
  anchor ??= makeTrustAnchor(runOpenssl);
  const hubAnchor = await anchor;
  const serving = await issueServingCertificate({
    anchor: hubAnchor,
    names: ['127.0.0.1'],
    run: runOpenssl,
    workFolder: mkdtempSync(join(scratch, 'certificate-')),
  });
  const databasePath = join(scratch, 'hub.db');
  const database = openDatabase(databasePath);
  closers.push(() => database.close());
  const issued = pairOnHub(database, node, now());
  const builds = hubBuilds(join(scratch, 'builds'), hubVersion);
  const opened: { handle?: (opening: typeof node) => void } = {};
  const reported: { handle?: UpdateScheduler['afterReport'] } = {};
  const links = agentLinks({
    database,
    now,
    onOpenForCalls: (opening) => opened.handle?.(opening),
    version: hubVersion,
  });
  const app = hubApp({
    authenticate: authenticateWith(nodeCredentials(database)),
    builds,
    readiness: () => undefined,
    recordReport: reportRecorder(database, now),
    reportRecorded: async (from, report) => reported.handle?.(from, report),
    version: hubVersion,
  });
  const server = Bun.serve<ConnectionData>({
    fetch: (request, listener) =>
      app.fetch(request, {
        upgrade: (raw: Request, data: ConnectionData) => listener.upgrade(raw, { data }),
      }),
    hostname: '127.0.0.1',
    port: 0,
    tls: { cert: serving.cert, key: serving.key },
    websocket: links.websocket,
  });
  closers.push(async () => server.stop(true));
  const origin = `https://127.0.0.1:${String(server.port)}`;
  const peer = verifiedHub(origin, hubAnchor.certificate);
  const pushLocks = pushLockFolder(databasePath);
  const runner = updateRunner({
    builds,
    calls: links,
    connectionWaitMs,
    database,
    now,
    pollMs: 20,
    pushLocks,
    retryMs: 50,
    updateCallBoundMs,
    updateLocks: join(scratch, 'update'),
    version: hubVersion,
  });
  closers.push(() => runner.stop());
  const scheduler = updateScheduler({
    calls: links,
    database,
    runner,
    version: hubVersion,
    warn: () => {},
  });
  if (bringOnOpen) {
    reported.handle = scheduler.afterReport;
    const handle = afterOpenForCalls({
      database,
      now,
      pushLocks,
      pusher: runPusher({ calls: links, database, now, version: hubVersion }),
      updates: scheduler,
      warn: () => {},
    });
    opened.handle = (opening) => {
      void handle(opening);
    };
  }

  // One Agent process: its instance, its versions as it started, its Updater and its connection.
  const seen = {
    reports: [] as ReportOutcome['kind'][],
    restarts: 0,
    served: [] as string[],
    starts: 0,
  };
  let instance: InstanceIdentity = newInstanceIdentity();
  let running = '';
  let cli: string | undefined;
  let updater: Updater | undefined;
  let connection: { readonly stop: () => void } | undefined;

  // A report over HTTPS, as the Agent sends one, naming the attempts it completed.
  const report = async (): Promise<void> => {
    const outcome = await sendReport({
      credential: issued.agentCredential,
      fetch: peer.fetch,
      hubOrigin: origin,
      report: reportSchema.parse({
        completedAttempts: readUpdateRecord(paths.update).completed,
        entries: [],
        formulas: [],
        instance,
        intervalSeconds: 900,
        log: { createdAt: now(), identity: log, origin: { kind: 'first-start' } },
        versions: { agent: running, ...(cli === undefined ? {} : { cli }), target },
      }),
      signal: new AbortController().signal,
      version: running,
    });
    seen.reports.push(outcome.kind);
  };

  const start = (): void => {
    seen.starts += 1;
    instance = newInstanceIdentity();
    running = versionIn(agentPath) ?? '';
    cli = versionIn(cliPath);
    const versions = () => ({ cli, installedAgent: versionIn(agentPath), running });
    settleAtStart(paths, versions(), process.platform);
    const download = hubDownload({
      credential: issued.agentCredential,
      fetch: peer.fetch,
      hubOrigin: origin,
      version: running,
    });
    const own = startUpdater({
      download,
      instance,
      ownBinary: agentPath,
      paths,
      platform: process.platform,
      refreshCliVersion: async () => {
        cli = versionIn(cliPath);
        return cli;
      },
      reportNow: () => {
        void report();
      },
      restart: () => {
        // As `serve` does: once the answer has gone out, the Agent stops, puts its staged set in
        // place, and its service manager starts it again.
        setTimeout(() => {
          void (async () => {
            seen.restarts += 1;
            connection?.stop();
            await own.placeForRestart();
            if (newBuildStarts) {
              start();
            }
          })();
        }, 0);
      },
      target,
      versions,
      warn: () => {},
    });
    updater = own;
    const served = agentCalls({
      instance,
      node,
      refreshInventory: async () => undefined,
      runs: {
        push: () => {
          throw new Error('The round trip pushes no run.');
        },
        withdraw: () => {
          throw new Error('The round trip withdraws no run.');
        },
      },
      update: own,
      version: running,
    });
    connection = connectAgent(peer, issued.agentCredential, running, {
      hubCredentialHash: hubCredentialHash ?? issued.hubCredentialSha256,
      onOpenForCalls: () => {
        void report();
      },
      serve: async (call) => {
        seen.served.push(call.name);
        return served(call);
      },
    });
    // An Agent reports at each start.
    void report();
  };
  closers.push(async () => {
    connection?.stop();
    await updater?.idle();
  });

  if (started) {
    start();
  }
  return { database, links, runner, seen, start };
}

// Waits until the Hub recorded a report of the Agent, which names its build target.
async function untilReported(database: ReturnType<typeof openDatabase>): Promise<void> {
  await until(() => updateStore(database).target(node) !== undefined, 'the Hub holds a report');
}

test('step 1 brings both programs to the Hub’s version through a restart, on a report from the new Agent', async () => {
  writeFileSync(agentPath, 'agent 0.5.1');
  writeFileSync(cliPath, 'cli 0.5.1');
  const { database, links, runner, seen } = await roundTrip();
  await untilReported(database);
  await until(() => links.openForCalls(node), 'the Agent connection is open for calls');
  // An Agent at another version gets no call but the update call: a status call or a run call
  // never reaches it.
  expect(links.agentVersion(node)).toBe('0.5.1');
  for (const name of ['status', 'run'] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one call after the other.
    expect(await links.call(node, name, undefined, { timeoutMs: 1000 })).toMatchObject({
      kind: 'not-reached',
    });
  }
  expect(await runner.bring(node, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(readFileSync(agentPath, 'utf8')).toBe(`agent ${hubVersion}`);
  expect(readFileSync(cliPath, 'utf8')).toBe(`cli ${hubVersion}`);
  expect(seen.restarts).toBe(1);
  expect(seen.starts).toBe(2);
  // The Agent at the old version served the update call alone; the one the step started answered
  // the status call that confirmed it accepts the Hub's credential.
  expect(seen.served).toEqual(['update', 'status']);
  const [attempt] = updateStore(database).attempts(node);
  expect(attempt?.ended?.outcome).toBe('succeeded');
  expect(readUpdateRecord(paths.update).completed).toEqual([attempt?.attempt]);
});

test('step 1 brings the CLI alone without a restart, and a Node at the version answers current', async () => {
  writeFileSync(agentPath, `agent ${hubVersion}`);
  writeFileSync(cliPath, 'cli 0.5.1');
  const { database, runner, seen } = await roundTrip();
  await untilReported(database);
  expect(await runner.bring(node, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(readFileSync(cliPath, 'utf8')).toBe(`cli ${hubVersion}`);
  expect(seen.restarts).toBe(0);
  expect(seen.starts).toBe(1);

  // The operator's ask runs step 1 again for a Node at the version: the Agent answers current,
  // completes the attempt at once, and the step succeeds on its next report.
  expect(await runner.bring(node, 'operator')).toEqual({ kind: 'current', step: 1 });
  expect(readUpdateRecord(paths.update).completed).toHaveLength(2);
});

test('an Agent outside the window connects, gets only the update call, and is brought to the Hub’s version', async () => {
  writeFileSync(agentPath, 'agent 0.2.0');
  writeFileSync(cliPath, 'cli 0.2.0');
  const { database, links, runner, seen, start } = await roundTrip({ started: false });
  // The window refuses its reports, so the Hub knows its target only from its machine, as adoption
  // records it, and its version only from its connection.
  updateStore(database).recordTarget(node, target, 'ssh', now());
  start();
  await until(() => links.openForCalls(node), 'the Agent connection is open for calls');
  expect(links.agentVersion(node)).toBe('0.2.0');
  await until(() => seen.reports.length > 0, 'the Agent reported');
  expect(seen.reports.every((kind) => kind === 'no-answer')).toBe(true);
  for (const name of ['status', 'run'] as const) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one call after the other.
    expect(await links.call(node, name, undefined, { timeoutMs: 1000 })).toMatchObject({
      kind: 'not-reached',
    });
  }
  expect(await runner.bring(node, 'schedule')).toEqual({ kind: 'current', step: 1 });
  expect(readFileSync(agentPath, 'utf8')).toBe(`agent ${hubVersion}`);
  expect(readFileSync(cliPath, 'utf8')).toBe(`cli ${hubVersion}`);
  expect(seen.served).toEqual(['update', 'status']);
  // The step ends once the Hub holds the report, which can be before the Agent has its answer.
  await until(() => seen.reports.at(-1) === 'recorded', 'the Agent heard its report was recorded');
});

test('a Node with no connection is offline, and the steps start again once its connection is open for calls', async () => {
  writeFileSync(agentPath, 'agent 0.5.1');
  writeFileSync(cliPath, 'cli 0.5.1');
  const { database, runner, seen, start } = await roundTrip({
    bringOnOpen: true,
    connectionWaitMs: 300,
    started: false,
  });
  updateStore(database).recordTarget(node, target, 'ssh', now());
  // No connection within the wait: step 1 is not reached, and with no SSH route, neither is step 2.
  expect(await runner.bring(node, 'schedule')).toMatchObject({ kind: 'offline' });
  expect(
    updateStore(database)
      .attempts(node)
      .map((each) => each.ended?.outcome),
  ).toEqual(['unreached']);
  start();
  await until(
    () => updateStore(database).get(node)?.state === 'current',
    'the steps brought the Node to the Hub’s version',
    20_000,
  );
  expect(readFileSync(agentPath, 'utf8')).toBe(`agent ${hubVersion}`);
  expect(seen.restarts).toBe(1);
});

test('an Agent that refuses the Hub’s credential at the hello fails step 1 at once', async () => {
  writeFileSync(agentPath, 'agent 0.5.1');
  writeFileSync(cliPath, 'cli 0.5.1');
  const { database, links, runner, seen } = await roundTrip({
    hubCredentialHash: credentialHash(newCredential('hub')),
  });
  // The opening and the report race. Without the report's build target the Hub
  // cannot start step 1, regardless of what happened at the hello.
  await untilReported(database);
  await until(() => links.refusedHello(node), 'the Agent refused the Hub’s hello');
  const outcome = await runner.bring(node, 'schedule');
  // The Hub holds no SSH route, so the Node is held for an operator.
  expect(outcome).toMatchObject({ kind: 'operator' });
  const [attempt] = updateStore(database).attempts(node);
  expect(attempt?.ended).toMatchObject({
    detail: expect.stringContaining('hello'),
    outcome: 'failed',
  });
  expect(seen.served).toEqual([]);
  expect(readFileSync(agentPath, 'utf8')).toBe('agent 0.5.1');
});

test('an Agent whose new build does not start waits for the operator, and its late start clears that', async () => {
  writeFileSync(agentPath, 'agent 0.5.1');
  writeFileSync(cliPath, 'cli 0.5.1');
  const { database, seen, start } = await roundTrip({
    bringOnOpen: true,
    connectionWaitMs: 300,
    newBuildStarts: false,
    updateCallBoundMs: 1500,
  });
  const standing = () => updateStore(database).get(node);
  await until(() => standing()?.state === 'operator', 'the Hub asks for the operator');
  expect(readFileSync(agentPath, 'utf8')).toBe(`agent ${hubVersion}`);
  expect(standing()?.notBack).toMatchObject({ version: hubVersion });
  start();
  await until(() => standing()?.state === 'current', 'the late report clears the state');
  expect(standing()?.notBack).toBeUndefined();
  expect(seen.served.filter((name) => name === 'update')).toHaveLength(1);
});
