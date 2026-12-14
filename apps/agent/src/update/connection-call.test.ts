import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newCredential } from '@handspike/api/credential.js';
import { newAttemptIdentity, newInstanceIdentity } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { buildPath } from '@handspike/api/paths.js';
import { updateAnswerSchema } from '@handspike/api/update.js';
import { verifiedHub } from '@handspike/service/verified-hub.js';
import { scanFolder, textsHolding } from '@handspike/testing/leaks.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, expect, test } from 'vite-plus/test';

import { serveStandInHub } from '../stand-in-hub.js';
import type { StandInHub } from '../stand-in-hub.js';
import { agentStatePaths } from '../state/folder.js';
import type { AgentStatePaths } from '../state/folder.js';
import { readUpdateRecord } from '../state/update-record.js';
import type { InstalledVersions } from '../state/update-record.js';
import { hubDownload } from './download.js';
import { startUpdater } from './updater.js';
import type { Updater } from './updater.js';

// The update call of the Agent connection (ADR-0054) end to end: its body is the manifest alone,
// and the Agent downloads each binary it would stage from a stand-in Hub over real TLS, which plays
// the Hub's build download. The checks, the staging, and the answers are the multipart path's.

const instance = newInstanceIdentity();
const platform = process.platform;
const credential = newCredential('agent');
const target = 'linux-x64';
const agentBytes = 'new agent bytes';
const cliBytes = 'new cli bytes';

const sha256 = (bytes: string): string => createHash('sha256').update(bytes).digest('hex');
const binary = (bytes: string) => ({ sha256: sha256(bytes), size: Buffer.byteLength(bytes) });

let hub: StandInHub;
// How the stand-in answers each build download; a test replaces it.
let builds: (path: string) => Response | Promise<Response>;
// The paths the stand-in was asked for.
let asked: string[] = [];

const servedBuilds = (path: string): Response => {
  if (path === buildPath(target, 'agent')) {
    return new Response(agentBytes);
  }
  if (path === buildPath(target, 'cli')) {
    return new Response(cliBytes);
  }
  return Response.json({ code: 'not_found' }, { status: 404 });
};

beforeEach(async () => {
  hub = await serveStandInHub({
    handle: async (request) => {
      const { pathname } = new URL(request.url);
      asked.push(pathname);
      return builds(pathname);
    },
  });
});

afterEach(async () => {
  await hub.stop();
});

let scratch = '';
let paths: AgentStatePaths;
let agentPath = '';
let cliPath = '';

beforeEach(() => {
  scratch = makeScratchDirectory('update-connection-call');
  paths = agentStatePaths(join(scratch, 'state'));
  mkdirSync(paths.incoming, { recursive: true });
  mkdirSync(paths.staged, { recursive: true });
  mkdirSync(join(scratch, 'bin'));
  agentPath = join(scratch, 'bin', 'handspike-agent');
  cliPath = join(scratch, 'bin', 'handspike');
  writeFileSync(agentPath, 'old agent', { mode: 0o750 });
  writeFileSync(cliPath, 'old cli', { mode: 0o751 });
  builds = servedBuilds;
  asked = [];
});

type Seen = { reports: number; restarts: number; warnings: string[]; versions: InstalledVersions };

function updater(installed: Partial<InstalledVersions> = {}): { updater: Updater; seen: Seen } {
  const seen: Seen = {
    reports: 0,
    restarts: 0,
    versions: { cli: '0.5.0', installedAgent: '0.5.0', running: '0.5.0', ...installed },
    warnings: [],
  };
  const peer = verifiedHub(hub.origin, hub.anchor);
  return {
    seen,
    updater: startUpdater({
      download: hubDownload({
        credential,
        fetch: peer.fetch,
        hubOrigin: hub.origin,
        idleMs: 2000,
        version: seen.versions.running ?? '0.5.0',
      }),
      instance,
      ownBinary: agentPath,
      paths,
      platform,
      refreshCliVersion: async () => {
        const cli = readFileSync(cliPath, 'utf8') === cliBytes ? '0.6.0' : '0.5.0';
        seen.versions = { ...seen.versions, cli };
        return cli;
      },
      reportNow: () => {
        seen.reports += 1;
      },
      restart: () => {
        seen.restarts += 1;
      },
      target,
      versions: () => seen.versions,
      warn: (message) => seen.warnings.push(message),
    }),
  };
}

const manifestFor = (attempt: AttemptIdentity, fields: Record<string, unknown> = {}) => ({
  attempt,
  binaries: { agent: binary(agentBytes), cli: binary(cliBytes) },
  target,
  version: '0.6.0',
  ...fields,
});

async function call(
  target_: Updater,
  body: unknown,
  { sender = '0.6.0', signal = new AbortController().signal } = {},
) {
  const answer = await target_.connectionCall(body, sender, signal);
  updateAnswerSchema.parse(answer.body);
  return answer;
}

function expectRefused(answer: { status: number; body: unknown }, reason: string): void {
  expect(answer.status).toBe(422);
  expect(answer.body).toMatchObject({ instance, outcome: 'refused', reason });
  expect((answer.body as { detail: string }).detail).toMatch(/\.$/u);
}

// Nothing left of a refused call: nothing written, nothing staged, the installed ones untouched.
function expectNothingChanged(): void {
  expect(readdirSync(paths.incoming)).toEqual([]);
  expect(readdirSync(paths.staged)).toEqual([]);
  expect([readFileSync(agentPath, 'utf8'), readFileSync(cliPath, 'utf8')]).toEqual([
    'old agent',
    'old cli',
  ]);
}

const stagedFiles = (): string[] =>
  readdirSync(paths.staged).flatMap((set) =>
    readdirSync(join(paths.staged, set)).map((name) =>
      readFileSync(join(paths.staged, set, name), 'utf8'),
    ),
  );

// A body that sends `first` and then waits until `release` is called, when it sends the rest.
function heldBody(first: string, rest: string) {
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(new TextEncoder().encode(first));
        start();
        return;
      }
      await released;
      controller.enqueue(new TextEncoder().encode(rest));
      controller.close();
    },
  });
  return { body, release, started };
}

test('a call to an Agent behind on both programs downloads both, stages them, and asks for a restart', async () => {
  const { seen, updater: target_ } = updater();
  const attempt = newAttemptIdentity();
  const answer = await call(target_, manifestFor(attempt));
  expect(answer).toEqual({
    body: { attempt, instance, outcome: 'accepted', staged: ['agent', 'cli'], version: '0.6.0' },
    status: 202,
  });
  expect(asked.toSorted()).toEqual([buildPath(target, 'agent'), buildPath(target, 'cli')]);
  expect(stagedFiles().toSorted()).toEqual([agentBytes, cliBytes]);
  expect(readUpdateRecord(paths.update).expected).toEqual({ attempt, version: '0.6.0' });
  expect(readdirSync(paths.incoming)).toEqual([]);
  expect(seen.restarts).toBe(1);
  // Nothing is put in place before the Agent stops to restart.
  expect(readFileSync(agentPath, 'utf8')).toBe('old agent');
});

test('a call to an Agent behind on the CLI alone downloads the CLI alone and puts it in place', async () => {
  const { seen, updater: target_ } = updater({ installedAgent: '0.6.0', running: '0.6.0' });
  const attempt = newAttemptIdentity();
  const answer = await call(target_, manifestFor(attempt));
  expect(answer).toMatchObject({ body: { outcome: 'accepted', staged: ['cli'] }, status: 202 });
  // The listed Agent binary is neither downloaded nor checked.
  expect(asked).toEqual([buildPath(target, 'cli')]);
  await target_.idle();
  expect(readFileSync(cliPath, 'utf8')).toBe(cliBytes);
  expect(readUpdateRecord(paths.update).completed).toEqual([attempt]);
  expect(seen).toMatchObject({ reports: 1, restarts: 0 });
});

test('a listed binary the Agent would not stage is not checked, so a wrong hash for it is no refusal', async () => {
  const { updater: target_ } = updater({ installedAgent: '0.6.0', running: '0.6.0' });
  const manifest = manifestFor(newAttemptIdentity(), {
    binaries: { agent: binary('other bytes'), cli: binary(cliBytes) },
  });
  expect((await call(target_, manifest)).status).toBe(202);
  expect(asked).toEqual([buildPath(target, 'cli')]);
  await target_.idle();
});

test('a call to an Agent at the version answers current and downloads nothing', async () => {
  const { seen, updater: target_ } = updater({
    cli: '0.6.0',
    installedAgent: '0.6.0',
    running: '0.6.0',
  });
  const attempt = newAttemptIdentity();
  const answer = await call(target_, manifestFor(attempt, { target: 'darwin-arm64' }));
  expect(answer).toEqual({
    body: { attempt, instance, outcome: 'current', version: '0.6.0' },
    status: 200,
  });
  expect(asked).toEqual([]);
  expect(readUpdateRecord(paths.update).completed).toEqual([attempt]);
  expect(seen.reports).toBe(1);
});

test.each([
  ['a body that is no manifest', 'not a manifest'],
  ['a manifest with an unknown field', manifestFor(newAttemptIdentity(), { extra: 1 })],
  ['no body', undefined],
])('%s is refused malformed with 422, downloading nothing', async (_name, body) => {
  const { updater: target_ } = updater();
  expectRefused(await call(target_, body), 'malformed');
  expect(asked).toEqual([]);
  expectNothingChanged();
});

test('a manifest whose version is not the one the hello named is version_mismatch', async () => {
  const { updater: target_ } = updater();
  expectRefused(
    await call(target_, manifestFor(newAttemptIdentity()), { sender: '0.7.0' }),
    'version_mismatch',
  );
  expect(asked).toEqual([]);
});

test('a target that is not the Agent’s own is wrong_platform, downloading nothing', async () => {
  const { updater: target_ } = updater();
  expectRefused(
    await call(target_, manifestFor(newAttemptIdentity(), { target: 'darwin-arm64' })),
    'wrong_platform',
  );
  expect(asked).toEqual([]);
});

test('a manifest that omits a binary whose program is behind is not_at_version, downloading nothing', async () => {
  const { updater: target_ } = updater();
  const manifest = manifestFor(newAttemptIdentity(), { binaries: { cli: binary(cliBytes) } });
  expectRefused(await call(target_, manifest), 'not_at_version');
  expect(asked).toEqual([]);
  expectNothingChanged();
});

test('a binary whose hash differs from the manifest’s is hash_mismatch, and nothing is staged', async () => {
  const { updater: target_ } = updater();
  const manifest = manifestFor(newAttemptIdentity(), {
    binaries: { agent: binary('NEW AGENT BYTES'), cli: binary(cliBytes) },
  });
  expectRefused(await call(target_, manifest), 'hash_mismatch');
  expectNothingChanged();
});

test('a binary larger than its declared size is hash_mismatch', async () => {
  builds = (path) =>
    path === buildPath(target, 'agent') ? new Response(`${agentBytes}!`) : servedBuilds(path);
  const { updater: target_ } = updater();
  expectRefused(await call(target_, manifestFor(newAttemptIdentity())), 'hash_mismatch');
  expectNothingChanged();
});

test.each([
  [
    'a Hub that holds no build answers 404',
    () => Response.json({ code: 'not_found' }, { status: 404 }),
  ],
  ['a body cut short', () => new Response(agentBytes.slice(0, 5))],
])('%s: download_failed, and nothing is staged', async (_name, answer) => {
  builds = (path) => (path === buildPath(target, 'agent') ? answer() : servedBuilds(path));
  const { updater: target_ } = updater();
  expectRefused(await call(target_, manifestFor(newAttemptIdentity())), 'download_failed');
  expectNothingChanged();
});

test('a second call while the first downloads is update_under_way, and the first is still accepted', async () => {
  const held = heldBody('new agent', ' bytes');
  builds = (path) =>
    path === buildPath(target, 'agent') ? new Response(held.body) : servedBuilds(path);
  const { updater: target_ } = updater();
  const first = call(target_, manifestFor(newAttemptIdentity()));
  await held.started;
  expectRefused(await call(target_, manifestFor(newAttemptIdentity())), 'update_under_way');
  held.release();
  expect((await first).status).toBe(202);
});

test('a call whose signal aborts mid-download stages nothing and leaves the set staged earlier and its attempt', async () => {
  const { updater: target_ } = updater();
  // A set staged earlier for the same version, by an accepted call.
  const earlier = newAttemptIdentity();
  expect((await call(target_, manifestFor(earlier))).status).toBe(202);
  const before = stagedFiles().toSorted();
  expect(readUpdateRecord(paths.update).expected).toEqual({ attempt: earlier, version: '0.6.0' });

  const held = heldBody('new agent', ' bytes');
  builds = (path) =>
    path === buildPath(target, 'agent') ? new Response(held.body) : servedBuilds(path);
  const stop = new AbortController();
  const later = call(target_, manifestFor(newAttemptIdentity()), { signal: stop.signal });
  await held.started;
  stop.abort();
  expectRefused(await later, 'download_failed');
  held.release();
  expect(stagedFiles().toSorted()).toEqual(before);
  expect(readUpdateRecord(paths.update).expected).toEqual({ attempt: earlier, version: '0.6.0' });
  expect(readdirSync(paths.incoming)).toEqual([]);
});

test('the Agent credential appears in no answer, warning, or file the call leaves', async () => {
  const { seen, updater: target_ } = updater();
  const answers = [
    await call(target_, manifestFor(newAttemptIdentity())),
    await call(target_, 'not a manifest'),
  ];
  builds = () => new Response(null, { status: 500 });
  answers.push(await call(target_, manifestFor(newAttemptIdentity())));
  expect(
    textsHolding([...answers.map((each) => JSON.stringify(each)), ...seen.warnings], credential),
  ).toEqual([]);
  expect(scanFolder(paths.folder, credential).holding).toEqual([]);
});
