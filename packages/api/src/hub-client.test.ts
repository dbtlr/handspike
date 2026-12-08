import { Hono } from 'hono';
import { expect, test } from 'vite-plus/test';

import { newCredential } from './credential.js';
import { hubClient, HubRequestError } from './hub-client.js';
import type { HubRequestProblem } from './hub-client.js';
import { newLogIdentity, newRunIdentity } from './identity.js';
import { applyPath, hubRunPath, planPath, statePath } from './paths.js';

const origin = 'http://hub.example.com:7420';
const credential = newCredential('cli');
const digest = 'b'.repeat(64);
const run = newRunIdentity();
const log = newLogIdentity();

const plan = {
  basis: { log, sequence: 2 },
  cannotApply: [],
  changes: [],
  held: [],
  node: 'node-a',
  plannedAt: '2026-12-07T12:00:00.000Z',
  run: [],
};

type Seen = { url: string; method: string; headers: Headers; body: string };

// A client over a Hono app that answers each request with what `answer` gives, recording what it got.
function stubbed(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const app = new Hono();
  app.all('*', async (context) => {
    const each = {
      body: await context.req.text(),
      headers: context.req.raw.headers,
      method: context.req.method,
      url: context.req.url,
    };
    seen.push(each);
    return answer(each);
  });
  const client = hubClient({
    credential,
    fetch: async (url, init) => app.request(url, init),
    origin,
    version: '0.4.0',
  });
  return { client, seen };
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const problemOf = async (call: Promise<unknown>): Promise<HubRequestProblem> => {
  try {
    await call;
  } catch (error) {
    if (error instanceof HubRequestError) {
      expect(error.message).not.toContain(credential);
      return error.problem;
    }
    throw error;
  }
  throw new Error('The call did not fail.');
};

test('each request goes to the origin with the CLI version header and the bearer credential', async () => {
  const { client, seen } = stubbed(({ url }) => {
    const path = new URL(url).pathname;
    if (path === planPath) {
      return json({ behind: null, digest, node: 'node-a', outcome: 'planned', plan });
    }
    if (path === applyPath) {
      return json({ behind: null, digest, node: 'node-a', outcome: 'nothing-to-do', plan });
    }
    if (path === statePath) {
      return json({ behind: null, lastReport: null, node: 'node-a', providers: [], runs: [] });
    }
    return json({
      log,
      node: 'node-a',
      operations: [],
      outcome: 'accepted',
      recordedAt: plan.plannedAt,
      run,
    });
  });
  expect((await client.plan()).outcome).toBe('planned');
  expect((await client.apply(digest)).outcome).toBe('nothing-to-do');
  expect((await client.apply()).outcome).toBe('nothing-to-do');
  expect((await client.run(run)).run).toBe(run);
  expect((await client.state()).node).toBe('node-a');
  expect(seen.map(({ method, url }) => `${method} ${url}`)).toEqual([
    `POST ${origin}${planPath}`,
    `POST ${origin}${applyPath}`,
    `POST ${origin}${applyPath}`,
    `GET ${origin}${hubRunPath(run)}`,
    `GET ${origin}${statePath}`,
  ]);
  expect(seen.map(({ body }) => body)).toEqual(['{}', JSON.stringify({ digest }), '{}', '', '']);
  for (const { headers } of seen) {
    expect(headers.get('Handspike-Version')).toBe('cli/0.4.0');
    expect(headers.get('Authorization')).toBe(`Bearer ${credential}`);
  }
});

test.each([
  [401, { code: 'unauthenticated' }, { kind: 'unauthenticated' }],
  [403, { code: 'not_granted', grant: 'apply' }, { grant: 'apply', kind: 'not-granted' }],
  [404, { code: 'not_found' }, { kind: 'not-found' }],
  [503, { code: 'no_fleet_configuration' }, { kind: 'no-fleet-configuration' }],
  [503, { code: 'stopping' }, { kind: 'stopping' }],
  [503, { code: 'other' }, { kind: 'unexpected', status: 503 }],
  [500, { code: 'whatever' }, { kind: 'unexpected', status: 500 }],
  [302, {}, { kind: 'unexpected', status: 302 }],
  [200, { outcome: 'unknown' }, { kind: 'unexpected', status: 200 }],
])('an answer %i %j is the problem %j', async (status, body, problem) => {
  const { client } = stubbed(() => json(body, status));
  expect(await problemOf(client.apply())).toEqual(problem);
});

test('a refused version is the problem with the Hub’s answer', async () => {
  const answer = {
    accepted: { from: '0.6.0', to: '0.8.0' },
    code: 'version_unsupported',
    receiver: 'hub/0.8.0',
    remedy: 'Bring the cli to version 0.8.0.',
    sender: 'cli/0.4.0',
  };
  const { client } = stubbed(() => json(answer, 426));
  expect(await problemOf(client.state())).toEqual({ answer, kind: 'version-unsupported' });
});

test('a Hub that cannot be reached is a problem naming the origin, never the credential', async () => {
  const client = hubClient({
    credential,
    fetch: async (url) => {
      throw new Error(`connection refused to ${url} with ${credential}`);
    },
    origin,
    version: '0.4.0',
  });
  const problem = await problemOf(client.plan());
  expect(problem.kind).toBe('unreachable');
});

test('a redirect is never followed', async () => {
  const inits: RequestInit[] = [];
  const client = hubClient({
    credential,
    fetch: async (_url, init) => {
      inits.push(init);
      return json({}, 307);
    },
    origin,
    version: '0.4.0',
  });
  expect(await problemOf(client.plan())).toEqual({ kind: 'unexpected', status: 307 });
  expect(inits[0]?.redirect).toBe('manual');
});
