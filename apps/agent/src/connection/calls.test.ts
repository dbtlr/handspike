import {
  newAttemptIdentity,
  newInstanceIdentity,
  nodeIdentitySchema,
} from '@handspike/api/identity.js';
import type { RunPush, RunWithdraw } from '@handspike/api/run.js';
import { agentStatusSchema } from '@handspike/api/status.js';
import { versionUnsupportedSchema } from '@handspike/api/version.js';
import { textsHolding } from '@handspike/testing/leaks.js';
import { expect, test } from 'vite-plus/test';

import type { RunQueue } from '../runs/queue.js';
import type { Updater } from '../update/updater.js';
import { agentCalls } from './calls.js';
import type { CallSettings } from './calls.js';

// The calls the Hub makes over the Agent connection (ADR-0054), served by the handler `serve`
// passes to `connectAgent`. The run queue, the inventory and the Updater are stand-ins here: each
// has its own tests, and this one proves which call reaches which, and with what answer.

const instance = newInstanceIdentity();
const node = nodeIdentitySchema.parse('node-a');
const version = '0.5.2';
const sudoPassword = 'example-sudo-password-1';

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
const pushBody = { log: logIdentity, operations: [operation], run: runIdentity, sudoPassword };
const withdrawBody = { log: logIdentity, run: runIdentity };

// What the stand-ins were asked.
type Seen = {
  pushes: RunPush[];
  withdrawals: RunWithdraw[];
  refreshes: number;
  updates: { body: unknown; sender: string; signal: AbortSignal }[];
};

function handler(overrides: Partial<CallSettings> = {}) {
  const seen: Seen = { pushes: [], refreshes: 0, updates: [], withdrawals: [] };
  const runs: Pick<RunQueue, 'push' | 'withdraw'> = {
    push: (push) => {
      seen.pushes.push(push);
      return { body: { code: 'too_many_runs' }, status: 503 };
    },
    withdraw: (withdrawal) => {
      seen.withdrawals.push(withdrawal);
      return { body: { code: 'log_changed' }, status: 409 };
    },
  };
  const update: Pick<Updater, 'connectionCall'> = {
    connectionCall: async (body, sender, signal) => {
      seen.updates.push({ body, sender, signal });
      return {
        body: { detail: 'Stand-in.', instance, outcome: 'refused', reason: 'malformed' },
        status: 422,
      };
    },
  };
  const serve = agentCalls({
    instance,
    node,
    refreshInventory: async () => {
      seen.refreshes += 1;
      return 7;
    },
    runs,
    update,
    version,
    ...overrides,
  });
  return { seen, serve };
}

const signal = new AbortController().signal;
const ask = (
  serve: ReturnType<typeof handler>['serve'],
  name: string,
  body?: unknown,
  hub = `hub/${version}`,
) => serve({ body, hub, name, signal });

test('status answers 200 with the Agent’s version, its Node, and its instance', async () => {
  const { serve } = handler();
  const answer = await ask(serve, 'status');
  expect(answer.status).toBe(200);
  expect(agentStatusSchema.parse(answer.body)).toEqual({
    instance,
    node,
    program: 'agent',
    sudo: true,
    version,
  });
});

test('the run call hands the push to the run queue and answers what it answers', async () => {
  const { seen, serve } = handler();
  expect(await ask(serve, 'run', pushBody)).toEqual({
    body: { code: 'too_many_runs' },
    status: 503,
  });
  expect(seen.pushes).toEqual([pushBody]);
});

test('the withdrawal hands the call to the run queue and answers what it answers', async () => {
  const { seen, serve } = handler();
  expect(await ask(serve, 'withdraw', withdrawBody)).toEqual({
    body: { code: 'log_changed' },
    status: 409,
  });
  expect(seen.withdrawals).toEqual([withdrawBody]);
});

test.each([
  ['run', 'no body', undefined, 'The push'],
  ['run', 'a field it does not know', { ...pushBody, extra: 1 }, 'holds a field'],
  ['run', 'no operations', { ...pushBody, operations: [] }, '`operations`'],
  ['run', 'a sudo password that is not one', { ...pushBody, sudoPassword: 7 }, '`sudoPassword`'],
  ['withdraw', 'no log', { run: runIdentity }, '`log`'],
  ['withdraw', 'a field it does not know', { ...withdrawBody, sudoPassword }, 'holds a field'],
] as const)(
  'a %s call with %s is 400 malformed, naming the field and no value',
  async (name, _why, body, field) => {
    const { seen, serve } = handler();
    const answer = await ask(serve, name, body);
    expect(answer.status).toBe(400);
    const { code, detail } = answer.body as { code: string; detail: string };
    expect(code).toBe('malformed');
    expect(detail).toContain(field);
    expect(Object.keys(answer.body as object)).toEqual(['code', 'detail']);
    expect(textsHolding([JSON.stringify(answer)], sudoPassword)).toEqual([]);
    expect(detail).not.toContain('secret-value');
    expect([...seen.pushes, ...seen.withdrawals]).toEqual([]);
  },
);

test('a run call whose inputs nest too deep to check is malformed', async () => {
  const { serve } = handler();
  let inputs: unknown = 0;
  for (let depth = 0; depth < 20_000; depth += 1) {
    inputs = [inputs];
  }
  const answer = await ask(serve, 'run', { ...pushBody, operations: [{ ...operation, inputs }] });
  expect(answer.status).toBe(400);
  expect(answer.body).toMatchObject({ code: 'malformed' });
});

test('inventory runs the refresh and answers 200 with the sequence it published', async () => {
  const { seen, serve } = handler();
  expect(await ask(serve, 'inventory')).toEqual({ body: { sequence: 7 }, status: 200 });
  expect(seen.refreshes).toBe(1);
});

test('inventory answers 503 inventory_unavailable when the refresh publishes none', async () => {
  const { serve } = handler({ refreshInventory: async () => undefined });
  expect(await ask(serve, 'inventory')).toEqual({
    body: { code: 'inventory_unavailable' },
    status: 503,
  });
});

test('update hands the body, the hello’s version, and the signal to the Updater', async () => {
  const { seen, serve } = handler();
  const manifest = { attempt: newAttemptIdentity() };
  const answer = await ask(serve, 'update', manifest, 'hub/0.6.0');
  expect(answer.status).toBe(422);
  expect(seen.updates).toEqual([{ body: manifest, sender: '0.6.0', signal }]);
});

test('a call whose name the Agent does not know is 404 not_found', async () => {
  const { serve } = handler();
  expect(await ask(serve, 'reboot')).toEqual({ body: { code: 'not_found' }, status: 404 });
  expect(await ask(serve, '')).toEqual({ body: { code: 'not_found' }, status: 404 });
});

test.each(['run', 'withdraw', 'status', 'inventory'])(
  'a %s call from a Hub at another version is 426 with the body of ADR-0040',
  async (name) => {
    const { seen, serve } = handler();
    const answer = await ask(serve, name, pushBody, 'hub/0.6.0');
    expect(answer.status).toBe(426);
    expect(versionUnsupportedSchema.parse(answer.body)).toMatchObject({
      accepted: { from: version, to: version },
      code: 'version_unsupported',
      receiver: `agent/${version}`,
      sender: 'hub/0.6.0',
    });
    expect([...seen.pushes, ...seen.withdrawals]).toEqual([]);
    expect(seen.refreshes).toBe(0);
  },
);

test('a handler whose work throws answers 500 rather than rejecting', async () => {
  const { serve } = handler({
    refreshInventory: async () => {
      throw new Error(`failed with ${sudoPassword}`);
    },
  });
  const answer = await ask(serve, 'inventory');
  expect(answer).toEqual({ status: 500 });
});

test('a held Agent accepts a forward repair and refuses a hold-losing downgrade', async () => {
  const { serve, seen } = handler({
    runs: {
      networkHeld: () => true,
      push: () => ({ body: { code: 'too_many_runs' }, status: 503 }),
      withdraw: () => ({ body: { code: 'log_changed' }, status: 409 }),
    },
  });
  expect(await ask(serve, 'update', {}, 'hub/0.4.0')).toMatchObject({
    body: { reason: 'version_mismatch' },
    status: 422,
  });
  await ask(serve, 'update', {}, 'hub/0.6.0');
  expect(seen.updates.map((entry) => entry.sender)).toEqual(['0.6.0']);
});
