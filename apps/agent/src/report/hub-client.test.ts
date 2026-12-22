import { newCredential } from '@handspike/api/credential.js';
import { newInstanceIdentity, newLogIdentity, newRunIdentity } from '@handspike/api/identity.js';
import { reportPath } from '@handspike/api/paths.js';
import type { Report } from '@handspike/api/report.js';
import { versionHeader } from '@handspike/api/version.js';
import { expect, test } from 'vite-plus/test';

import { sendReport } from './hub-client.js';
import type { Fetch } from './hub-client.js';

const credential = newCredential('agent');
const log = newLogIdentity();
const report: Report = {
  completedAttempts: [],
  entries: [],
  formulas: [{ name: 'brew-formula', version: 1 }],
  instance: newInstanceIdentity(),
  intervalSeconds: 900,
  log: { createdAt: '2026-12-01T00:00:00.000Z', identity: log, origin: { kind: 'first-start' } },
  versions: { agent: '0.4.0' },
};
const held = { digest: 'a'.repeat(64), sequence: 3 };

const send = (fetch: Fetch, timeoutMs = 1000) =>
  sendReport({
    credential,
    fetch,
    hubOrigin: 'http://hub.example.com:7420',
    report,
    signal: new AbortController().signal,
    timeoutMs,
    version: '0.4.0',
  });

const answering =
  (status: number, body: unknown): Fetch =>
  async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

test('a report is a POST to the Hub origin with the Agent credential, the version header, and the report as JSON', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  await send(async (url, init) => {
    calls.push({ init, url });
    return Response.json({ log, outcome: 'recorded' });
  });
  expect(calls).toHaveLength(1);
  const [call] = calls;
  expect(call?.url).toBe(`http://hub.example.com:7420${reportPath}`);
  expect(call?.init.method).toBe('POST');
  const headers = new Headers(call?.init.headers);
  expect(headers.get('Authorization')).toBe(`Bearer ${credential}`);
  expect(headers.get(versionHeader)).toBe('agent/0.4.0');
  expect(headers.get('Content-Type')).toBe('application/json');
  expect(typeof call?.init.body).toBe('string');
  expect(JSON.parse(typeof call?.init.body === 'string' ? call.init.body : '')).toEqual(report);
});

test('a 200 recorded answer gives the last entry the Hub holds, ignoring fields it does not know', async () => {
  expect(await send(answering(200, { last: held, log, more: true, outcome: 'recorded' }))).toEqual({
    kind: 'recorded',
    last: held,
  });
  expect(await send(answering(200, { log, outcome: 'recorded' }))).toEqual({ kind: 'recorded' });
});

test('a 409 log_conflict answer is a conflict', async () => {
  expect(await send(answering(409, { code: 'log_conflict', last: held, log }))).toEqual({
    kind: 'conflict',
  });
});

test.each([
  ['a Hub at an older version', answering(426, { code: 'version_unsupported' }), /HTTP 426/u],
  ['an unknown log entry kind', answering(400, { code: 'malformed' }), /HTTP 400/u],
  ['another status', answering(500, { log, outcome: 'recorded' }), /HTTP 500/u],
  ['a refused credential', answering(401, { code: 'unauthenticated' }), /HTTP 401/u],
  ['a body that is not JSON', answering(200, 'not json'), /did not parse/u],
  ['a recorded answer at 409', answering(409, { log, outcome: 'recorded' }), /did not parse/u],
  [
    'an answer with a malformed digest',
    answering(200, { last: { digest: 'x', sequence: 1 }, log, outcome: 'recorded' }),
    /did not parse/u,
  ],
  [
    'an answer for another log',
    answering(200, { log: newLogIdentity(), outcome: 'recorded' }),
    /another log/u,
  ],
  [
    'a network error',
    async () => {
      throw new TypeError(`fetch failed for Bearer ${credential}`);
    },
    /could not reach the Hub/u,
  ],
] as const)(
  '%s is no answer, with a reason that names no credential',
  async (_name, fetch, reason) => {
    const outcome = await send(fetch);
    expect(outcome).toEqual({ kind: 'no-answer', reason: expect.stringMatching(reason) });
    expect(JSON.stringify(outcome)).not.toContain(credential);
  },
);

test('a Hub that does not answer in time is no answer', async () => {
  const outcome = await send(async (_url, init) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason);
    });
    return promise;
  }, 20);
  expect(outcome).toEqual({ kind: 'no-answer', reason: expect.stringMatching(/in time/u) });
});

test('a redirect is no answer, and the report goes nowhere else', async () => {
  const elsewhere: string[] = [];
  const other = Bun.serve({
    fetch: async (request) => {
      elsewhere.push(`${request.method} ${request.headers.get('Authorization') ?? ''}`);
      return Response.json({ log, outcome: 'recorded' });
    },
    hostname: '127.0.0.1',
    port: 0,
  });
  const hub = Bun.serve({
    fetch: () =>
      new Response(null, {
        headers: { Location: `${other.url.origin}${reportPath}` },
        status: 307,
      }),
    hostname: '127.0.0.1',
    port: 0,
  });
  try {
    const outcome = await sendReport({
      credential,
      fetch,
      hubOrigin: hub.url.origin,
      report,
      signal: new AbortController().signal,
      timeoutMs: 1000,
      version: '0.4.0',
    });
    expect(outcome).toEqual({ kind: 'no-answer', reason: expect.stringMatching(/HTTP 307/u) });
    expect(JSON.stringify(outcome)).not.toContain(credential);
    expect(elsewhere).toEqual([]);
  } finally {
    await Promise.all([hub.stop(true), other.stop(true)]);
  }
});

test('a recorded answer gives the capture scope it names, ignoring a key of it that is not known', async () => {
  const scope = { files: ['~/.zshrc'] };
  expect(
    await send(
      answering(200, {
        captureScope: { ...scope, later: 1, workspaceRoot: '~/workspaces' },
        last: held,
        log,
        outcome: 'recorded',
      }),
    ),
  ).toEqual({ captureScope: scope, kind: 'recorded', last: held });
  expect(await send(answering(200, { log, outcome: 'recorded' }))).toEqual({ kind: 'recorded' });
});

test('a recorded answer gives the check-in interval it names, a number or null, and nothing when it names none', async () => {
  expect(await send(answering(200, { checkInInterval: 600, log, outcome: 'recorded' }))).toEqual({
    checkInInterval: 600,
    kind: 'recorded',
  });
  expect(await send(answering(200, { checkInInterval: null, log, outcome: 'recorded' }))).toEqual({
    checkInInterval: null,
    kind: 'recorded',
  });
  expect(await send(answering(200, { log, outcome: 'recorded' }))).not.toHaveProperty(
    'checkInInterval',
  );
});

test('an answer naming a check-in interval outside the bounds does not parse, so it is no answer', async () => {
  expect(await send(answering(200, { checkInInterval: 5, log, outcome: 'recorded' }))).toEqual({
    kind: 'no-answer',
    reason: expect.stringMatching(/did not parse/u),
  });
});

test('a recorded answer gives the runs the Hub ends, and nothing when it ends none', async () => {
  const run = newRunIdentity();
  expect(await send(answering(200, { endRuns: [run], log, outcome: 'recorded' }))).toEqual({
    endRuns: [run],
    kind: 'recorded',
  });
  expect(await send(answering(200, { log, outcome: 'recorded' }))).toEqual({ kind: 'recorded' });
});
