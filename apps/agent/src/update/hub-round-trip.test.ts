import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  logIdentitySchema,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { InstanceIdentity } from '@handspike/api/identity.js';
import { reportSchema } from '@handspike/api/report.js';
import { pushLockFolder } from '@handspike/hub/src/apply/push-lock.js';
import { nodeCredentials } from '@handspike/hub/src/database/credentials.js';
import { openDatabase } from '@handspike/hub/src/database/open.js';
import { reportRecorder } from '@handspike/hub/src/database/reports.js';
import { updateStore } from '@handspike/hub/src/database/updates.js';
import { hubBuilds } from '@handspike/hub/src/update/builds.js';
import { updateRunner } from '@handspike/hub/src/update/runner.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import type { Server } from 'bun';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { agentApp } from '../http/app.js';
import { agentStatePaths } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { readUpdateRecord, settleAtStart } from '../state/update-record.js';
import { startUpdater } from './updater.js';
import type { Updater } from './updater.js';

// The Hub's update steps (ADR-0040, ADR-0041) against the real Agent: its HTTP application and its
// Updater on a real state folder, served on the loopback, with its reports recorded straight into
// the Hub's database. The binaries are text that names their version, and a restart is a new
// Updater and application over the same state folder, as the service manager's start would be.

const node = nodeIdentitySchema.parse('node-a');
const hubVersion = '0.5.2';
const oldVersion = '0.5.1';
const target = 'linux-x64';
const log = logIdentitySchema.parse('0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d');
const now = (): string => new Date().toISOString();

let scratch = '';
let paths: AgentStatePaths;
let agentPath = '';
let cliPath = '';
let server: Server<undefined> | undefined;
let stopRunner: (() => void) | undefined;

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
  stopRunner?.();
  await server?.stop(true);
});

// What the loopback answers before the Agent's first start.
const notStarted = (): Response => new Response('', { status: 503 });

/** The Hub and the Agent, paired, with the Agent started once at the versions its binaries name. */
async function roundTrip() {
  const databasePath = join(scratch, 'hub.db');
  const database = openDatabase(databasePath);
  let handle: (request: Request) => Response | Promise<Response> = notStarted;
  server = Bun.serve({ fetch: async (request) => handle(request), hostname: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  const issued = nodeCredentials(database).pair(node, now(), origin);
  const pairing = {
    agentCredential: issued.agentCredential,
    hubCredentialSha256: issued.hubCredentialSha256,
    hubOrigin: 'http://127.0.0.1:7420',
    node,
  };
  const record = reportRecorder(database, now);
  const seen = { restarts: 0, starts: 0 };

  // One Agent process: its instance, its versions as it started, and its Updater.
  let instance: InstanceIdentity = newInstanceIdentity();
  let running = versionIn(agentPath) ?? '';
  let cli = versionIn(cliPath);
  let updater: Updater | undefined;

  const report = (): void => {
    record(
      node,
      reportSchema.parse({
        completedAttempts: readUpdateRecord(paths.update).completed,
        entries: [],
        formulas: [],
        instance,
        intervalSeconds: 900,
        log: { createdAt: now(), identity: log, origin: { kind: 'first-start' } },
        versions: { agent: running, ...(cli === undefined ? {} : { cli }), target },
      }),
    );
  };

  const start = (): void => {
    seen.starts += 1;
    instance = newInstanceIdentity();
    running = versionIn(agentPath) ?? '';
    cli = versionIn(cliPath);
    const versions = () => ({ cli, installedAgent: versionIn(agentPath), running });
    settleAtStart(paths, versions(), process.platform);
    updater = startUpdater({
      instance,
      ownBinary: agentPath,
      paths,
      platform: process.platform,
      refreshCliVersion: async () => {
        cli = versionIn(cliPath);
        return cli;
      },
      reportNow: report,
      restart: () => {
        seen.restarts += 1;
        // The service manager starts the Agent again once it has placed its staged set.
        void (async () => {
          await updater?.placeForRestart();
          start();
        })();
      },
      target,
      versions,
      warn: () => {},
    });
    const app = agentApp({
      instance,
      pairing,
      readiness: () => undefined,
      update: updater,
      version: running,
    });
    handle = async (request) => app.fetch(request);
    // An Agent reports at each start.
    report();
  };

  start();
  const runner = updateRunner({
    builds: hubBuilds(join(scratch, 'builds'), hubVersion),
    database,
    now,
    pollMs: 20,
    pushLocks: pushLockFolder(databasePath),
    retryMs: 50,
    updateCallBoundMs: 10_000,
    updateLocks: join(scratch, 'update'),
    version: hubVersion,
  });
  stopRunner = runner.stop;
  return { database, runner, seen };
}

test('step 1 brings both programs to the Hub’s version through a restart, on a report from the new Agent', async () => {
  writeFileSync(agentPath, `agent ${oldVersion}`);
  writeFileSync(cliPath, `cli ${oldVersion}`);
  const { database, runner, seen } = await roundTrip();
  expect(await runner.bring(node, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(readFileSync(agentPath, 'utf8')).toBe(`agent ${hubVersion}`);
  expect(readFileSync(cliPath, 'utf8')).toBe(`cli ${hubVersion}`);
  expect(seen).toEqual({ restarts: 1, starts: 2 });
  const [attempt] = updateStore(database).attempts(node);
  expect(attempt?.ended?.outcome).toBe('succeeded');
  expect(readUpdateRecord(paths.update).completed).toEqual([attempt?.attempt]);
});

test('step 1 brings the CLI alone without a restart, and a Node at the version answers current', async () => {
  writeFileSync(agentPath, `agent ${hubVersion}`);
  writeFileSync(cliPath, `cli ${oldVersion}`);
  const { runner, seen } = await roundTrip();
  expect(await runner.bring(node, 'report')).toEqual({ kind: 'current', step: 1 });
  expect(readFileSync(cliPath, 'utf8')).toBe(`cli ${hubVersion}`);
  expect(seen).toEqual({ restarts: 0, starts: 1 });

  // The operator's ask runs step 1 again for a Node at the version: the Agent answers current,
  // completes the attempt at once, and the step succeeds on its next report.
  expect(await runner.bring(node, 'operator')).toEqual({ kind: 'current', step: 1 });
  expect(readUpdateRecord(paths.update).completed).toHaveLength(2);
});
