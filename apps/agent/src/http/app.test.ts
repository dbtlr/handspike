import { authorizationHeader, credentialHash, newCredential } from '@handspike/api/credential.js';
import { healthAnswerSchema } from '@handspike/api/health.js';
import { newInstanceIdentity, nodeIdentitySchema } from '@handspike/api/identity.js';
import { runsPath, withdrawPath } from '@handspike/api/paths.js';
import { maxRunBytes } from '@handspike/api/run.js';
import type { RunPush, RunWithdraw } from '@handspike/api/run.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import { versionHeader, versionUnsupportedSchema } from '@handspike/api/version.js';
import { describe, expect, test } from 'vite-plus/test';

import type { RunQueue } from '../runs/queue.js';
import type { Pairing } from '../state/credentials.js';
import type { Updater } from '../update/updater.js';
import { agentApp } from './app.js';
import type { Readiness } from './app.js';

const ready: Readiness = () => undefined;

// The Hub credential this Agent holds the hash of, and its pairing.
const hubCredential = newCredential('hub');
const pairing: Pairing = {
  agentCredential: newCredential('agent'),
  hubCredentialSha256: credentialHash(hubCredential),
  hubOrigin: 'http://hub.example.com:7420',
  node: nodeIdentitySchema.parse('node-a'),
};
const instance = newInstanceIdentity();

const appWith = (readiness: Readiness, paired: Pairing | undefined) =>
  agentApp({ instance, pairing: paired, readiness, version: '0.5.2' });

const app = (readiness: Readiness = ready) => appWith(readiness, pairing);

// Calls the Agent as `header` presenting `authorization`, which is none when undefined.
const askWith = ({
  authorization,
  header,
  method,
  paired,
  path,
}: {
  readonly authorization: string | undefined;
  readonly header: string | undefined;
  readonly method: string;
  readonly paired: Pairing | undefined;
  readonly path: string;
}) =>
  appWith(ready, paired).request(path, {
    headers: {
      ...(header === undefined ? {} : { [versionHeader]: header }),
      ...(authorization === undefined ? {} : { Authorization: authorization }),
    },
    method,
  });

// Calls the paired Agent presenting the Hub credential it holds the hash of.
const ask = (path: string, header?: string, method = 'GET') =>
  askWith({
    authorization: authorizationHeader(hubCredential),
    header,
    method,
    paired: pairing,
    path,
  });

async function expectRefused(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  expect(await response.text()).toBe('{"code":"unauthenticated"}');
}

test('health answers 200 as the Agent when it is ready, without the version header', async () => {
  const response = await app().request('/api/v1/health');
  expect(response.status).toBe(200);
  expect(healthAnswerSchema.parse(await response.json())).toEqual({
    program: 'agent',
    status: 'ok',
    version: '0.5.2',
  });
});

test('health answers 503 with the cause when the log is not ready', async () => {
  const response = await app(() => 'The state-shift log is at migration 0.').request(
    '/api/v1/health',
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({
    cause: 'The state-shift log is at migration 0.',
    program: 'agent',
    status: 'unavailable',
    version: '0.5.2',
  });
});

test('health reads readiness on every request', async () => {
  let cause: string | undefined = 'down.';
  const each = app(() => cause);
  expect((await each.request('/api/v1/health')).status).toBe(503);
  cause = undefined;
  expect((await each.request('/api/v1/health')).status).toBe(200);
});

test('another API path takes the Hub at the Agent’s exact version, and has no route yet', async () => {
  const response = await ask('/api/v1/anything', 'hub/0.5.2');
  expect(response.status).toBe(404);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test.each(['hub/0.5.1', 'hub/0.6.0', 'hub/0.5.2-rc.1'])(
  'another API path refuses the Hub at %s with the Agent’s remedy',
  async (header) => {
    const response = await ask('/api/v1/anything', header);
    expect(response.status).toBe(426);
    const body = versionUnsupportedSchema.parse(await response.json());
    expect(body).toMatchObject({ receiver: 'agent/0.5.2', sender: header });
    expect(body.remedy).toContain('through the update call');
  },
);

test.each([undefined, 'cli/0.5.2', 'agent/0.5.2'])(
  'another API path refuses the header %s',
  async (header) => {
    expect((await ask('/api/v1/anything', header)).status).toBe(426);
  },
);

test.each(['hub/0.5.2', 'hub/0.1.0', 'hub/9.0.0', 'hub/0.6.0-rc.1'])(
  'the update path takes %s, and answers 404 when the Agent serves no update call',
  async (header) => {
    const response = await ask('/api/v1/update', header, 'POST');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: 'not_found' });
  },
);

test.each([undefined, 'hub/0.6', 'cli/0.5.2', 'agent/0.5.2'])(
  'the update path still refuses the header %s',
  async (header) => {
    const response = await ask('/api/v1/update', header, 'POST');
    expect(response.status).toBe(426);
    expect(versionUnsupportedSchema.parse(await response.json()).accepted).toEqual({
      from: '*',
      to: '*',
    });
  },
);

test('a path outside the API prefix is a plain 404', async () => {
  const response = await app().request('/elsewhere');
  expect(response.status).toBe(404);
});

test('status answers the Hub credential whose hash the Agent holds with its Node and instance', async () => {
  const response = await ask('/api/v1/status', 'hub/0.5.2');
  expect(response.status).toBe(200);
  expect(agentStatusSchema.parse(await response.json())).toEqual({
    instance,
    node: 'node-a',
    program: 'agent',
    version: '0.5.2',
  });
});

test.each([
  ['missing', undefined],
  ['malformed', 'Bearer hs_hub_short'],
  ['of another scheme', `Basic ${hubCredential}`],
  ['another Hub credential', authorizationHeader(newCredential('hub'))],
  ['the Agent’s own credential', authorizationHeader(pairing.agentCredential)],
  ['a CLI credential', authorizationHeader(newCredential('cli'))],
])(
  'a credential that is %s gets the fixed 401 on status and on update',
  async (_why, authorization) => {
    const calls = [
      ['/api/v1/status', 'hub/0.5.2', 'GET'],
      ['/api/v1/update', 'hub/0.1.0', 'POST'],
      ['/api/v1/anything', 'hub/0.5.2', 'GET'],
    ] as const;
    await Promise.all(
      calls.map(async ([path, header, method]) =>
        expectRefused(await askWith({ authorization, header, method, paired: pairing, path })),
      ),
    );
  },
);

test('an unpaired Agent refuses every call but health', async () => {
  const calls = [
    ['/api/v1/status', 'hub/0.5.2', 'GET'],
    ['/api/v1/update', 'hub/0.9.0', 'POST'],
    ['/api/v1/anything', 'hub/0.5.2', 'GET'],
  ] as const;
  await Promise.all(
    calls.map(async ([path, header, method]) =>
      expectRefused(
        await askWith({
          authorization: authorizationHeader(hubCredential),
          header,
          method,
          paired: undefined,
          path,
        }),
      ),
    ),
  );
  expect((await appWith(ready, undefined).request('/api/v1/health')).status).toBe(200);
});

test('the version check answers 426 before the credential is looked at', async () => {
  const without = { authorization: undefined, paired: pairing } as const;
  expect(
    (await askWith({ ...without, header: undefined, method: 'GET', path: '/api/v1/status' }))
      .status,
  ).toBe(426);
  expect(
    (await askWith({ ...without, header: 'cli/0.5.2', method: 'POST', path: '/api/v1/update' }))
      .status,
  ).toBe(426);
});

// An update call stand-in that keeps the sender version and body of each call and answers refused.
function stubUpdate() {
  const calls: { sender: string; body: string }[] = [];
  const update: Pick<Updater, 'call'> = {
    call: async (request, sender) => {
      calls.push({ body: await request.text(), sender });
      return {
        body: { detail: 'Scripted.', instance, outcome: 'refused', reason: 'malformed' },
        status: 422,
      };
    },
  };
  return { calls, update };
}

const askUpdate = (
  update: Pick<Updater, 'call'>,
  {
    authorization = authorizationHeader(hubCredential),
    header = 'hub/0.5.2',
    method = 'POST',
  } = {},
) =>
  agentApp({ instance, pairing, readiness: ready, update, version: '0.5.2' }).request(
    '/api/v1/update',
    {
      body: method === 'GET' ? null : 'the body',
      headers: {
        Authorization: authorization,
        'Content-Type': 'multipart/form-data; boundary=b',
        [versionHeader]: header,
      },
      method,
    },
  );

describe('the update call', () => {
  test.each(['hub/0.5.2', 'hub/0.1.0', 'hub/9.0.0'])(
    'takes the Hub credential from a Hub at %s, and answers what the call answers',
    async (header) => {
      const { calls, update } = stubUpdate();
      const response = await askUpdate(update, { header });
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        detail: 'Scripted.',
        instance,
        outcome: 'refused',
        reason: 'malformed',
      });
      expect(calls).toEqual([{ body: 'the body', sender: header.slice('hub/'.length) }]);
    },
  );

  test('step 1: a refused Handspike-Version header is answered 426 before the body is read', async () => {
    const { calls, update } = stubUpdate();
    expect((await askUpdate(update, { header: 'cli/0.5.2' })).status).toBe(426);
    expect(calls).toEqual([]);
  });

  test.each([
    ['another Hub credential', authorizationHeader(newCredential('hub'))],
    ['an Agent credential', authorizationHeader(pairing.agentCredential)],
    ['malformed', 'Bearer hs_hub_short'],
  ])(
    'step 2: a credential that is %s gets the fixed 401 before the body is read',
    async (_why, authorization) => {
      const { calls, update } = stubUpdate();
      await expectRefused(await askUpdate(update, { authorization, header: 'hub/0.1.0' }));
      expect(calls).toEqual([]);
    },
  );

  test('another method on the update path answers 404', async () => {
    const { calls, update } = stubUpdate();
    expect((await askUpdate(update, { method: 'GET' })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

// A run queue that keeps what it is asked and answers as scripted.
function stubRuns() {
  const pushes: RunPush[] = [];
  const withdrawals: RunWithdraw[] = [];
  const runs: Pick<RunQueue, 'push' | 'withdraw'> = {
    push: (push) => {
      pushes.push(push);
      return { body: { code: 'too_many_runs' }, status: 503 };
    },
    withdraw: (withdrawal) => {
      withdrawals.push(withdrawal);
      return { body: { code: 'log_changed' }, status: 409 };
    },
  };
  return { pushes, runs, withdrawals };
}

const logIdentity = '1c4a8d63-7b4f-4d2f-8e66-3a1b7c2d9e5f';
const runIdentity = '0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d';
const operation = {
  attended: false,
  barrier: false,
  formula: 'brew.formula',
  formulaVersion: 1,
  id: 'brew.formula:jq',
  inputs: { name: 'jq', token: 'secret-value' },
  requires: [],
};
const pushBody = { log: logIdentity, operations: [operation], run: runIdentity };

// Calls a run route of a paired Agent with `body` as the Hub at its version.
const callRuns = (
  runs: Pick<RunQueue, 'push' | 'withdraw'> | undefined,
  path: string,
  body: string,
  header = 'hub/0.5.2',
) =>
  agentApp({ instance, pairing, readiness: ready, runs, version: '0.5.2' }).request(path, {
    body,
    headers: { Authorization: authorizationHeader(hubCredential), [versionHeader]: header },
    method: 'POST',
  });

test('the run call hands the push to the run queue and answers what it answers', async () => {
  const { pushes, runs } = stubRuns();
  const response = await callRuns(runs, runsPath, JSON.stringify(pushBody));
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ code: 'too_many_runs' });
  expect(pushes).toEqual([pushBody]);
});

test('the withdrawal hands the call to the run queue and answers what it answers', async () => {
  const { runs, withdrawals } = stubRuns();
  const body = { log: logIdentity, run: runIdentity };
  const response = await callRuns(runs, withdrawPath, JSON.stringify(body));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ code: 'log_changed' });
  expect(withdrawals).toEqual([body]);
});

test.each([
  ['not JSON', runsPath, '{', 'The body is not JSON.'],
  ['a field it does not know', runsPath, { ...pushBody, extra: 1 }, 'holds a field'],
  [
    'an operation field it does not know',
    runsPath,
    { ...pushBody, operations: [{ ...operation, extra: 1 }] },
    '`operations[0]`',
  ],
  ['no operations', runsPath, { ...pushBody, operations: [] }, '`operations`'],
  [
    'two operations with one identity',
    runsPath,
    { ...pushBody, operations: [operation, operation] },
    '`operations[1].id`',
  ],
  ['a run identity that is not one', runsPath, { ...pushBody, run: 'run-1' }, '`run`'],
  [
    'inputs nested too deep to check',
    runsPath,
    JSON.stringify({ ...pushBody, operations: [{ ...operation, inputs: 0 }] }).replace(
      '"inputs":0',
      `"inputs":${'['.repeat(20_000)}${']'.repeat(20_000)}`,
    ),
    'The push',
  ],
  ['no log', withdrawPath, { run: runIdentity }, '`log`'],
  ['a field it does not know', withdrawPath, { log: logIdentity, run: runIdentity, x: 1 }, 'holds'],
] as const)(
  'a body with %s is malformed, naming the field and no value',
  async (_why, path, body, field) => {
    const { pushes, runs, withdrawals } = stubRuns();
    const response = await callRuns(
      runs,
      path,
      typeof body === 'string' ? body : JSON.stringify(body),
    );
    expect(response.status).toBe(400);
    const answer = (await response.json()) as { code: string; detail: string };
    expect(answer.code).toBe('malformed');
    expect(answer.detail).toContain(field);
    expect(answer.detail).not.toContain('secret');
    expect(Object.keys(answer)).toEqual(['code', 'detail']);
    expect([...pushes, ...withdrawals]).toEqual([]);
  },
);

test.each([runsPath, withdrawPath])(
  'a body to %s larger than maxRunBytes is refused 413',
  async (path) => {
    const { pushes, runs, withdrawals } = stubRuns();
    const body = JSON.stringify({ ...pushBody, padding: 'x'.repeat(maxRunBytes) });
    const response = await callRuns(runs, path, body);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ code: 'too_large' });
    expect([...pushes, ...withdrawals]).toEqual([]);
  },
);

test('the run routes sit behind the version check and the credential check', async () => {
  const { pushes, runs } = stubRuns();
  expect((await callRuns(runs, runsPath, JSON.stringify(pushBody), 'hub/0.5.1')).status).toBe(426);
  const refused = await agentApp({
    instance,
    pairing,
    readiness: ready,
    runs,
    version: '0.5.2',
  }).request(runsPath, {
    body: JSON.stringify(pushBody),
    headers: {
      Authorization: authorizationHeader(newCredential('hub')),
      [versionHeader]: 'hub/0.5.2',
    },
    method: 'POST',
  });
  await expectRefused(refused);
  expect(pushes).toEqual([]);
});

test('without a run queue the run routes answer 404', async () => {
  const response = await callRuns(undefined, runsPath, JSON.stringify(pushBody));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ code: 'not_found' });
});

test('a refresh requires this Agent’s Hub, an empty request and a successful publication', async () => {
  let called = 0;
  const serving = agentApp({
    instance,
    pairing,
    readiness: ready,
    refreshInventory: async () => {
      called += 1;
      return undefined;
    },
    version: '0.5.2',
  });
  const post = (credential: string, body?: string) =>
    serving.request('/api/v1/inventory', {
      ...(body ? { body } : {}),
      headers: { Authorization: authorizationHeader(credential), [versionHeader]: 'hub/0.5.2' },
      method: 'POST',
    });
  await expectRefused(await post(newCredential('hub')));
  expect((await post(hubCredential, '{}')).status).toBe(413);
  expect(called).toBe(0);
  expect((await post(hubCredential)).status).toBe(503);
  expect(called).toBe(1);
});
