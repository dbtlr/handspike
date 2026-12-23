import { Database } from 'bun:sqlite';

import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import type { CredentialHash } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { newRunIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import {
  noPairingRequestCode,
  pairingAnchorAnswerSchema,
  pairingRequestAnswerSchema,
  pairingRequestsFullCode,
} from '@handspike/api/pairing.js';
import {
  buildPath,
  connectionPath,
  pairingAnchorPath,
  pairingRequestPath,
  pairingRequestsPath,
} from '@handspike/api/paths.js';
import {
  entryDigest,
  maxEntriesPerReport,
  reportConflictSchema,
  reportRecordedSchema,
} from '@handspike/api/report.js';
import type { ReportEntry } from '@handspike/api/report.js';
import { hubStatusSchema } from '@handspike/api/status.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { migrate } from '@handspike/service/migrations.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { afterEach, beforeEach, describe, expect, test } from 'vite-plus/test';

import type { HubCaller } from '../database/credentials.js';
import { migrations } from '../database/migrations.js';
import { pairingRequests } from '../database/pairing-requests.js';
import { reportRecorder } from '../database/reports.js';
import { stateShiftLog } from '../database/stores.js';
import { hubBuilds } from '../update/builds.js';
import type { Builds } from '../update/builds.js';
import { hubApp as makeHubApp } from './app.js';
import type { HubAppSettings } from './app.js';

const ready = () => undefined;

// The credentials the Hub in these tests accepts: an Agent's and a CLI's, both of node-a.
const agentCredential = newCredential('agent');
const cliCredential = newCredential('cli');
const nodeA = nodeIdentitySchema.parse('node-a');
const callers = new Map<CredentialHash, HubCaller>([
  [credentialHash(agentCredential), { kind: 'agent', node: nodeA }],
  [credentialHash(cliCredential), { kind: 'cli', node: nodeA }],
]);
const authenticate: HubAppSettings['authenticate'] = (credential) =>
  callers.get(credentialHash(credential));

let database: Database;

beforeEach(() => {
  database = new Database(':memory:', { strict: true });
  database.run('PRAGMA foreign_keys = ON');
  migrate(database, migrations);
  // The recorder looks the Agent's credential up itself, in the transaction of the report.
  const pairedAt = '2026-12-02T11:00:00.000Z';
  database.run('INSERT INTO node (identity, paired_at) VALUES (?, ?)', [nodeA, pairedAt]);
  database.run("INSERT INTO credential (hash, node, kind, issued_at) VALUES (?, ?, 'agent', ?)", [
    credentialHash(agentCredential),
    nodeA,
    pairedAt,
  ]);
});

afterEach(() => {
  database.close();
  fleetFor = undefined;
  recordedHook = undefined;
  toEnd = undefined;
});

let fleetFor: HubAppSettings['fleetAnswerFor'];
let recordedHook: HubAppSettings['reportRecorded'];
let toEnd: HubAppSettings['runsToEnd'];

const hubApp = (settings: Omit<HubAppSettings, 'authenticate' | 'recordReport'>) =>
  makeHubApp({
    authenticate,
    recordReport: reportRecorder(database, () => '2026-12-02T12:00:00.000Z'),
    ...(fleetFor === undefined ? {} : { fleetAnswerFor: fleetFor }),
    ...(recordedHook === undefined ? {} : { reportRecorded: recordedHook }),
    ...(toEnd === undefined ? {} : { runsToEnd: toEnd }),
    ...settings,
  });

test('health answers 200 when the Hub is ready, without the version header', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/health');
  expect(response.status).toBe(200);
  expect(healthAnswerSchema.parse(await response.json())).toEqual({
    program: 'hub',
    status: 'ok',
    version: '0.5.2',
  });
});

test('health answers 503 with the cause when the Hub is not ready', async () => {
  const app = hubApp({ readiness: () => 'The database is at migration 0.', version: '0.5.2' });
  const response = await app.request('/api/v1/health');
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    cause: 'The database is at migration 0.',
    program: 'hub',
    status: 'unavailable',
    version: '0.5.2',
  });
});

test('health reads readiness on every request', async () => {
  let cause: string | undefined = 'down.';
  const app = hubApp({ readiness: () => cause, version: '0.5.2' });
  expect((await app.request('/api/v1/health')).status).toBe(503);
  cause = undefined;
  expect((await app.request('/api/v1/health')).status).toBe(200);
});

test('another API path without the header is answered 426', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/anything');
  expect(response.status).toBe(426);
  expect(versionUnsupportedSchema.parse(await response.json())).toMatchObject({
    code: 'version_unsupported',
    receiver: 'hub/0.5.2',
    sender: null,
  });
});

test('another API path inside the window with no route is answered 404 as JSON', async () => {
  const app = hubApp({ readiness: ready, version: '0.5.2' });
  const response = await app.request('/api/v1/anything', {
    headers: { Authorization: authorizationHeader(cliCredential), [versionHeader]: 'cli/0.5.0' },
  });
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test('a path outside the API prefix is a plain 404', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/elsewhere');
  expect(response.status).toBe(404);
});

// Asks the Hub at 0.5.2 for its status, as `sender` presenting `authorization`.
const askStatus = (sender: string | undefined, authorization: string | undefined) =>
  hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/status', {
    headers: {
      ...(sender === undefined ? {} : { [versionHeader]: sender }),
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
  });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
}

test.each([
  ['agent/0.5.2', agentCredential, 'agent'],
  ['cli/0.5.0', cliCredential, 'cli'],
] as const)('status answers %s with its Node and kind', async (sender, credential, kind) => {
  const response = await askStatus(sender, authorizationHeader(credential));
  expect(response.status).toBe(200);
  expect(hubStatusSchema.parse(await response.json())).toEqual({
    caller: { kind, node: 'node-a' },
    program: 'hub',
    version: '0.5.2',
  });
});

test.each([
  ['missing', 'agent/0.5.2', undefined],
  ['malformed', 'agent/0.5.2', 'Bearer hs_agent_short'],
  ['of another scheme', 'agent/0.5.2', `Basic ${agentCredential}`],
  ['unknown', 'agent/0.5.2', authorizationHeader(newCredential('agent'))],
  ['a CLI credential sent as the Agent', 'agent/0.5.2', authorizationHeader(cliCredential)],
  ['an Agent credential sent as the CLI', 'cli/0.5.2', authorizationHeader(agentCredential)],
  ['a Hub credential', 'agent/0.5.2', authorizationHeader(newCredential('hub'))],
])('a credential that is %s gets the fixed 401', async (_why, sender, authorization) => {
  await expectRefused(await askStatus(sender, authorization));
});

test('the version check answers 426 before the credential is looked at', async () => {
  expect((await askStatus(undefined, authorizationHeader(agentCredential))).status).toBe(426);
  expect((await askStatus('agent/0.1.0', undefined)).status).toBe(426);
});

test('an API path with no route asks for a credential before it answers 404', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
    '/api/v1/anything',
    { headers: { [versionHeader]: 'cli/0.5.0' } },
  );
  await expectRefused(response);
});

test('health asks for no credential', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/health');
  expect(response.status).toBe(200);
});

const log = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';

// The Agent's log: `count` entries chained from the first.
function agentLog(count: number): ReportEntry[] {
  const entries: ReportEntry[] = [];
  let before: string | undefined;
  for (let sequence = 1; sequence <= count; sequence += 1) {
    const body = {
      kind: 'observed' as const,
      occurredAt: '2026-12-02T11:59:00.000Z',
      payload: { provider: `provider-${sequence}`, status: 'absent' },
      sequence,
    };
    const digest = entryDigest(before, body);
    entries.push({ ...body, digest });
    before = digest;
  }
  return entries;
}

const reportBody = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  completedAttempts: [],
  entries: agentLog(2),
  formulas: [],
  instance: '1c4e8d63-7b4f-4d2f-8e66-3a1a7b2c9d5e',
  intervalSeconds: 900,
  log: { createdAt: '2026-12-02T11:00:00.000Z', identity: log, origin: { kind: 'first-start' } },
  versions: { agent: '0.5.2' },
  ...overrides,
});

// Sends `body` as a report to the Hub at 0.5.2, as the Agent unless `as` says otherwise.
const sendReport = (body: string, as: 'agent' | 'cli' = 'agent') =>
  hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/report', {
    body,
    headers: {
      Authorization: authorizationHeader(as === 'agent' ? agentCredential : cliCredential),
      'Content-Type': 'application/json',
      [versionHeader]: `${as}/0.5.2`,
    },
    method: 'POST',
  });

test('an Agent’s report is recorded and answered 200 with the last entry the Hub holds', async () => {
  const entries = agentLog(2);
  const response = await sendReport(JSON.stringify(reportBody({ entries })));
  expect(response.status).toBe(200);
  expect(reportRecordedSchema.parse(await response.json())).toEqual({
    last: { digest: entries[1]?.digest, sequence: 2 },
    log,
    outcome: 'recorded',
  });
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(2);
});

test('a recorded answer names the capture scope and check-in interval the Hub has for the Node, and a conflict names neither', async () => {
  const scope = { files: ['~/.zshrc'], workspaceRoot: '~/workspaces' };
  const asked: string[] = [];
  fleetFor = async (node) => {
    asked.push(node);
    return { captureScope: scope, checkInInterval: 600 };
  };
  const entries = agentLog(2);
  const body: unknown = await (await sendReport(JSON.stringify(reportBody({ entries })))).json();
  // The answer names the workspace root older Agents require, which this Agent's schema ignores.
  expect(body).toHaveProperty('captureScope', scope);
  const recorded = reportRecordedSchema.parse(body);
  expect(recorded.captureScope).toEqual({ files: ['~/.zshrc'] });
  expect(recorded.checkInInterval).toBe(600);
  expect(asked).toEqual([nodeA]);
  const forked = { digest: 'f'.repeat(64), sequence: 2 };
  const conflict = await sendReport(JSON.stringify(reportBody({ after: forked, entries: [] })));
  expect(conflict.status).toBe(409);
  const conflictBody = await conflict.json();
  expect(conflictBody).not.toHaveProperty('captureScope');
  expect(conflictBody).not.toHaveProperty('checkInInterval');
  expect(asked).toEqual([nodeA]);
});

test('a recorded answer names the runs the Node must end, and says nothing when there is none', async () => {
  const run = newRunIdentity();
  let ends = [run];
  toEnd = (node) => (node === nodeA ? ends : []);
  const body = JSON.stringify(reportBody());
  const named = await (await sendReport(body)).json();
  expect(reportRecordedSchema.parse(named).endRuns).toEqual([run]);
  ends = [];
  expect(await (await sendReport(body)).json()).not.toHaveProperty('endRuns');
});

test('a recorded answer names null for a Node whose file sets no check-in interval', async () => {
  fleetFor = async () => ({ checkInInterval: null });
  const body = await (await sendReport(JSON.stringify(reportBody()))).json();
  expect(body).toHaveProperty('checkInInterval', null);
  expect(body).not.toHaveProperty('captureScope');
  expect(reportRecordedSchema.parse(body).checkInInterval).toBeNull();
});

test('a Hub whose Fleet answer source fails still records the report, naming neither', async () => {
  fleetFor = async () => {
    throw new Error('the checkout is gone');
  };
  const failed = await sendReport(JSON.stringify(reportBody()));
  expect(failed.status).toBe(200);
  const body = await failed.json();
  expect(body).not.toHaveProperty('captureScope');
  expect(body).not.toHaveProperty('checkInInterval');
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(2);
});

test('a Hub whose Fleet answer source names nothing still records the report, naming neither', async () => {
  fleetFor = async () => ({});
  const none = await sendReport(JSON.stringify(reportBody()));
  expect(none.status).toBe(200);
  const body = await none.json();
  expect(body).not.toHaveProperty('captureScope');
  expect(body).not.toHaveProperty('checkInInterval');
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(2);
});

test('a recorded report is handed to the hook with its Node, once, after the answer', async () => {
  const heard: { node: string; entries: number }[] = [];
  const called = Promise.withResolvers<void>();
  recordedHook = (node, report) => {
    heard.push({ entries: report.entries.length, node });
    called.resolve();
  };
  const response = await sendReport(JSON.stringify(reportBody()));
  expect(response.status).toBe(200);
  // None of the hook's work, synchronous work included, runs before the answer is returned.
  expect(heard).toEqual([]);
  await called.promise;
  expect(heard).toEqual([{ entries: 2, node: nodeA }]);
});

test('a hook that rejects changes nothing in the answer and leaves no unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    const called = Promise.withResolvers<void>();
    recordedHook = async () => {
      called.resolve();
      await Promise.resolve();
      throw new Error('the finisher broke');
    };
    const response = await sendReport(JSON.stringify(reportBody()));
    expect(response.status).toBe(200);
    await called.promise;
    await Bun.sleep(20);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('a hook that throws changes nothing in the answer', async () => {
  recordedHook = () => {
    throw new Error('the finisher broke');
  };
  const response = await sendReport(JSON.stringify(reportBody()));
  expect(response.status).toBe(200);
  expect(reportRecordedSchema.parse(await response.json()).outcome).toBe('recorded');
});

test('the answer does not wait for the hook', async () => {
  const never = Promise.withResolvers<void>();
  const called = Promise.withResolvers<void>();
  // The hook returns a promise that stays pending: an answer that waited for it would never arrive.
  recordedHook = () => {
    called.resolve();
    return never.promise;
  };
  try {
    const response = await sendReport(JSON.stringify(reportBody()));
    expect(response.status).toBe(200);
    await called.promise;
  } finally {
    never.resolve();
  }
});

test('a conflict is not handed to the hook', async () => {
  const heard: string[] = [];
  const first = Promise.withResolvers<void>();
  recordedHook = (node) => {
    heard.push(node);
    first.resolve();
  };
  const entries = agentLog(2);
  await sendReport(JSON.stringify(reportBody({ entries })));
  // The first report's hook runs after its answer; wait for it before the conflicting report.
  await first.promise;
  const forked = { digest: 'f'.repeat(64), sequence: 2 };
  const response = await sendReport(JSON.stringify(reportBody({ after: forked, entries: [] })));
  expect(response.status).toBe(409);
  // Let any deferred callback of the conflicting report run before counting.
  await Bun.sleep(20);
  expect(heard).toEqual([nodeA]);
});

test('a report whose log forked from the Hub’s is answered 409 with the last entry held', async () => {
  const entries = agentLog(2);
  await sendReport(JSON.stringify(reportBody({ entries })));
  const forked = { digest: 'f'.repeat(64), sequence: 2 };
  const response = await sendReport(JSON.stringify(reportBody({ after: forked, entries: [] })));
  expect(response.status).toBe(409);
  expect(reportConflictSchema.parse(await response.json())).toEqual({
    code: 'log_conflict',
    last: { digest: entries[1]?.digest, sequence: 2 },
    log,
  });
});

test('a CLI credential cannot report: the route is not found, and nothing is recorded', async () => {
  const response = await sendReport(JSON.stringify(reportBody()), 'cli');
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: 'not_found' });
  expect(stateShiftLog(database).list(nodeA)).toEqual([]);
});

// A digest chain broken at the second entry.
function brokenChain(): ReportEntry[] {
  const [first, second] = agentLog(2);
  return first === undefined || second === undefined
    ? []
    : [first, { ...second, digest: '0'.repeat(64) }];
}

// One entry, sequence 1, observed at `occurredAt` with `payload`, its digest chained from nothing.
function oneEntry(occurredAt: string, payload: Record<string, string | number>): ReportEntry[] {
  const body = { kind: 'observed' as const, occurredAt, payload, sequence: 1 };
  return [{ ...body, digest: entryDigest(undefined, body) }];
}

test.each([
  ['not JSON', '{"entries": [', 'body'],
  [
    'an entry timed past the year 9999',
    JSON.stringify(
      reportBody({
        entries: oneEntry('+010000-01-01T00:00:00.000Z', { provider: 'git', status: 'absent' }),
      }),
    ),
    '`entries[0].occurredAt`',
  ],
  [
    'a log created past the year 9999',
    JSON.stringify(
      reportBody({
        entries: [],
        log: { ...(reportBody().log as object), createdAt: '+010000-01-01T00:00:00.000Z' },
      }),
    ),
    '`log.createdAt`',
  ],
  [
    'a payload holding -0',
    JSON.stringify(
      reportBody({
        entries: oneEntry('2026-12-02T11:59:00.000Z', { n: 0, provider: 'git', status: 'absent' }),
      }),
    ).replace('"n":0', '"n":-0'),
    '`entries[0].payload`',
  ],
  ['an unknown field', JSON.stringify(reportBody({ secretField: 'secret-value' })), 'report'],
  [
    'an unknown field in the log',
    JSON.stringify(reportBody({ log: { ...(reportBody().log as object), extra: 'secret-value' } })),
    '`log`',
  ],
  [
    'a field of the wrong type',
    JSON.stringify(reportBody({ intervalSeconds: 'secret-value' })),
    '`intervalSeconds`',
  ],
  [
    'too many entries',
    JSON.stringify(reportBody({ entries: agentLog(maxEntriesPerReport + 1) })),
    '`entries`',
  ],
  [
    'a broken digest chain',
    JSON.stringify(reportBody({ entries: brokenChain() })),
    '`entries[1].digest`',
  ],
  [
    'an entry naming the provider __proto__',
    JSON.stringify(
      reportBody({
        entries: oneEntry('2026-12-02T11:59:00.000Z', { provider: '__proto__', status: 'absent' }),
      }),
    ),
    '`entries[0].payload`',
  ],
])('a body with %s is malformed, naming the field and no value', async (_why, body, field) => {
  const response = await sendReport(body);
  expect(response.status).toBe(400);
  const answer = (await response.json()) as { code: string; detail: string };
  expect(answer.code).toBe('malformed');
  expect(answer.detail).toContain(field);
  expect(answer.detail).not.toContain('secret');
  expect(answer.detail).toMatch(/^[A-Z`].*\.$/u);
  expect(Object.keys(answer)).toEqual(['code', 'detail']);
  expect(stateShiftLog(database).list(nodeA)).toEqual([]);
});

test('a body larger than the route reads is refused 413', async () => {
  const padding = 'x'.repeat(5 * 1024 * 1024);
  const response = await sendReport(JSON.stringify(reportBody({ padding })));
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ code: 'too_large' });
});

test('a large body without a length is refused 413 as it streams', async () => {
  const chunk = new TextEncoder().encode('x'.repeat(1024 * 1024));
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (sent === 6) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request('/api/v1/report', {
    body: stream,
    duplex: 'half',
    headers: {
      Authorization: authorizationHeader(agentCredential),
      [versionHeader]: 'agent/0.5.2',
    },
    method: 'POST',
  });
  expect(response.status).toBe(413);
  expect(await response.json()).toEqual({ code: 'too_large' });
});

test('only an Agent can publish inventory, with its own credential and a bounded, validated body', async () => {
  const app = hubApp({
    readiness: ready,
    recordInventory: (agent, publication) => {
      expect(agent).toBe(credentialHash(agentCredential));
      expect(publication.sequence).toBe(1);
      expect(publication.inventory?.software.at(-1)).toEqual({
        kind: 'executable',
        path: '/bin/last',
      });
      return { outcome: 'recorded' };
    },
    version: '0.5.2',
  });
  const inventory = {
    account: 'user',
    architecture: 'arm64',
    collectedAt: '2026-12-13T12:00:00.000Z',
    cores: 4,
    cpu: 'arm64',
    disks: [],
    facts: {},
    groups: [],
    issues: [],
    locations: [],
    memoryBytes: 4096,
    platform: 'Linux',
    release: '6',
    software: [
      ...Array.from({ length: 6000 }, (_, index) => ({
        kind: 'executable',
        path: `/bin/${'x'.repeat(180)}${String(index)}`,
      })),
      { kind: 'executable', path: '/bin/last' },
    ],
  };
  const post = (body: string, cli = false) =>
    app.request('/api/v1/inventory', {
      body,
      headers: {
        Authorization: authorizationHeader(cli ? cliCredential : agentCredential),
        [versionHeader]: cli ? 'cli/0.5.2' : 'agent/0.5.2',
      },
      method: 'POST',
    });
  const valid = JSON.stringify({ inventory, sequence: 1 });
  expect(Buffer.byteLength(valid)).toBeGreaterThan(1024 * 1024);
  expect((await post(valid, true)).status).toBe(404);
  expect((await post(valid)).status).toBe(204);
  expect((await post(JSON.stringify({ inventory, node: 'node-b', sequence: 1 }))).status).toBe(400);
  expect((await post(JSON.stringify({ inventory, sequence: 0 }))).status).toBe(400);
  expect((await post(' '.repeat(16 * 1024 * 1024 + 1))).status).toBe(413);
});

// The pairing exchange, over the pairing requests of the test's database.

const anchorPem = '-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----\n';
const pairingNow = '2026-12-14T12:00:00.000Z';

const pairingApp = () =>
  hubApp({
    pairing: { anchor: anchorPem, now: () => pairingNow, requests: pairingRequests(database) },
    readiness: ready,
    version: '0.5.2',
  });

const agentHeaders = { 'Content-Type': 'application/json', [versionHeader]: 'agent/0.5.2' };

const aPairingRequest = (node = 'node-a') => ({
  agent_credential_sha256: credentialHash(newCredential('agent')),
  cli_credential_sha256: credentialHash(newCredential('cli')),
  node,
  signature: credentialHash(newCredential('cli')),
});

const postPairingRequest = (app: ReturnType<typeof pairingApp>, body: string) =>
  app.request(pairingRequestsPath, { body, headers: agentHeaders, method: 'POST' });

test('the anchor is served to an Agent with no credential, behind the version check', async () => {
  const app = pairingApp();
  const response = await app.request(pairingAnchorPath, { headers: agentHeaders });
  expect(response.status).toBe(200);
  expect(pairingAnchorAnswerSchema.parse(await response.json())).toEqual({ anchor: anchorPem });
  expect((await app.request(pairingAnchorPath)).status).toBe(426);
});

test('a posted pairing request is answered pending, and its read answers the same', async () => {
  const app = pairingApp();
  const request = aPairingRequest();
  const posted = await postPairingRequest(app, JSON.stringify(request));
  expect(posted.status).toBe(200);
  const answer = pairingRequestAnswerSchema.parse(await posted.json());
  expect(answer).toEqual({ expires_at: '2026-12-14T12:15:00.000Z', state: 'pending' });
  const read = await app.request(pairingRequestPath(request.signature), { headers: agentHeaders });
  expect(read.status).toBe(200);
  expect(await read.json()).toEqual(answer);
});

test('the pairing paths are behind the version check', async () => {
  const app = pairingApp();
  const request = aPairingRequest();
  const posted = await app.request(pairingRequestsPath, {
    body: JSON.stringify(request),
    method: 'POST',
  });
  expect(posted.status).toBe(426);
  expect((await app.request(pairingRequestPath(request.signature))).status).toBe(426);
});

test('a read of a signature the Hub does not hold is answered 404', async () => {
  const response = await pairingApp().request(pairingRequestPath('0'.repeat(64)), {
    headers: agentHeaders,
  });
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: noPairingRequestCode });
});

test('a post past the limit is answered 429, whether or not the Hub knows the Node', async () => {
  const app = pairingApp();
  for (let index = 0; index < 4; index += 1) {
    // oxlint-disable-next-line no-await-in-loop -- each post counts toward the next
    expect((await postPairingRequest(app, JSON.stringify(aPairingRequest()))).status).toBe(200);
  }
  const response = await postPairingRequest(app, JSON.stringify(aPairingRequest()));
  expect(response.status).toBe(429);
  expect(await response.json()).toEqual({ code: pairingRequestsFullCode });
});

test.each([
  ['not JSON', 'not json'],
  ['missing a hash', JSON.stringify({ ...aPairingRequest(), cli_credential_sha256: undefined })],
  ['naming a Node that is not a DNS label', JSON.stringify(aPairingRequest('Node_A'))],
])('a pairing request %s is answered 400 malformed, naming no value', async (_why, body) => {
  const response = await postPairingRequest(pairingApp(), body);
  expect(response.status).toBe(400);
  const answer = (await response.json()) as { code: string; detail: string };
  expect(answer.code).toBe('malformed');
  expect(answer.detail).not.toContain('Node_A');
});

test('a pairing request past a few KiB is refused 413', async () => {
  const body = JSON.stringify({ ...aPairingRequest(), padding: 'x'.repeat(8192) });
  expect((await postPairingRequest(pairingApp(), body)).status).toBe(413);
});

test('a Hub without the pairing exchange asks for a credential on its paths', async () => {
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(pairingAnchorPath, {
    headers: agentHeaders,
  });
  await expectRefused(response);
});

test('the Agent connection upgrades an Agent with the Node, the hash of its credential, and its version', async () => {
  const upgraded: unknown[] = [];
  const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
    connectionPath,
    {
      headers: { Authorization: authorizationHeader(agentCredential), ...agentHeaders },
    },
    {
      upgrade: (_request: Request, data: unknown) => {
        upgraded.push(data);
        return true;
      },
    },
  );
  expect(response.status).toBe(200);
  expect(upgraded).toEqual([
    { credentialHash: credentialHash(agentCredential), node: 'node-a', version: '0.5.2' },
  ]);
});

const upgrade = () => true;

test('the Agent connection does not exist for a CLI, and needs a credential', async () => {
  const app = hubApp({ readiness: ready, version: '0.5.2' });
  const asCli = await app.request(
    connectionPath,
    {
      headers: { Authorization: authorizationHeader(cliCredential), [versionHeader]: 'cli/0.5.2' },
    },
    { upgrade },
  );
  expect(asCli.status).toBe(404);
  await expectRefused(await app.request(connectionPath, { headers: agentHeaders }, { upgrade }));
});

test.each(['agent/0.1.0', 'agent/9.0.0', 'agent/0.5.3-rc.1'])(
  'the Agent connection upgrades an Agent at any version, here %s, naming that version',
  async (sender) => {
    const upgraded: unknown[] = [];
    const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
      connectionPath,
      { headers: { Authorization: authorizationHeader(agentCredential), [versionHeader]: sender } },
      {
        upgrade: (_request: Request, data: unknown) => {
          upgraded.push(data);
          return true;
        },
      },
    );
    expect(response.status).toBe(200);
    expect(upgraded).toEqual([
      {
        credentialHash: credentialHash(agentCredential),
        node: 'node-a',
        version: sender.slice('agent/'.length),
      },
    ]);
  },
);

test.each([undefined, 'agent/0.5', 'hub/0.5.2'])(
  'the Agent connection answers a header that is %s 426',
  async (sender) => {
    const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
      connectionPath,
      {
        headers: {
          Authorization: authorizationHeader(agentCredential),
          ...(sender === undefined ? {} : { [versionHeader]: sender }),
        },
      },
      { upgrade },
    );
    expect(response.status).toBe(426);
  },
);

test('an Agent outside the window is still refused every other path', async () => {
  expect((await askStatus('agent/0.1.0', authorizationHeader(agentCredential))).status).toBe(426);
});

describe('the build download', () => {
  const target = 'linux-x64';
  let builds: Builds;
  const agentBytes = 'agent build bytes';

  beforeEach(async () => {
    const folder = makeScratchDirectory('hub-app-builds');
    // Bun makes the version's folder as it writes the build into it.
    await Bun.write(`${folder}/0.5.2/handspike-agent-${target}`, agentBytes);
    builds = hubBuilds(folder, '0.5.2');
  });

  const download = (
    path: string,
    sender = 'agent/0.5.2',
    credential: string | null = agentCredential,
  ) =>
    hubApp({ builds, readiness: ready, version: '0.5.2' }).request(path, {
      headers: {
        [versionHeader]: sender,
        ...(credential === null ? {} : { Authorization: authorizationHeader(credential) }),
      },
    });

  test.each(['agent/0.5.2', 'agent/0.1.0', 'agent/9.0.0'])(
    'answers an Agent at %s 200 with the bytes of the Hub’s own build and their length',
    async (sender) => {
      const response = await download(buildPath(target, 'agent'), sender);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-length')).toBe(String(agentBytes.length));
      expect(await response.text()).toBe(agentBytes);
    },
  );

  test.each([
    ['a target the Hub does not build for', buildPath('plan9-mips', 'agent')],
    ['a program that is neither agent nor cli', buildPath(target, 'hub')],
    ['a build the Hub does not hold', buildPath(target, 'cli')],
  ])('answers %s 404 not_found', async (_why, path) => {
    const response = await download(path);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
  });

  test('asks for the Agent credential, and a CLI credential is refused as on any Agent path', async () => {
    await expectRefused(await download(buildPath(target, 'agent'), 'agent/0.5.2', null));
    await expectRefused(
      await download(buildPath(target, 'agent'), 'agent/0.5.2', newCredential('agent')),
    );
    expect((await download(buildPath(target, 'agent'), 'cli/0.5.2', cliCredential)).status).toBe(
      404,
    );
    expect((await download(buildPath(target, 'agent'), 'cli/0.1.0', cliCredential)).status).toBe(
      426,
    );
  });

  test('a Hub given no builds answers 404 behind the checks', async () => {
    const response = await hubApp({ readiness: ready, version: '0.5.2' }).request(
      buildPath(target, 'agent'),
      {
        headers: {
          Authorization: authorizationHeader(agentCredential),
          [versionHeader]: 'agent/0.1.0',
        },
      },
    );
    expect(response.status).toBe(404);
  });
});

test('an older Hub refuses a newer Agent before accepting activity and current Hubs still record old reports', async () => {
  const body = {
    kind: 'activity' as const,
    occurredAt: '2026-12-02T11:59:00.000Z',
    payload: { event: 'started', reason: 'approved update', subject: 'packages.item:apt:tool' },
    sequence: 1,
  };
  const entries = [{ ...body, digest: entryDigest(undefined, body) }];
  const older = hubApp({ readiness: ready, version: '0.4.0' });
  const response = await older.request('/api/v1/report', {
    body: JSON.stringify(reportBody({ entries })),
    headers: {
      Authorization: authorizationHeader(agentCredential),
      [versionHeader]: 'agent/0.5.2',
    },
    method: 'POST',
  });
  expect(response.status).toBe(426);
  expect(stateShiftLog(database).list(nodeA)).toHaveLength(0);
  expect((await sendReport(JSON.stringify(reportBody({ entries })), 'cli')).status).toBe(404);
  const newer = hubApp({ readiness: ready, version: '0.5.2' });
  const accepted = await newer.request('/api/v1/report', {
    body: JSON.stringify(reportBody({ versions: { agent: '0.3.0' } })),
    headers: {
      Authorization: authorizationHeader(agentCredential),
      [versionHeader]: 'agent/0.3.0',
    },
    method: 'POST',
  });
  expect(accepted.status).toBe(200);
  expect(stateShiftLog(database).list(nodeA)).toMatchObject(agentLog(2));
});
