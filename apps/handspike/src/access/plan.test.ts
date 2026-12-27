import { expect, test } from 'vite-plus/test';

import type { Declaration } from './declaration.js';
import { planAccounts } from './plan.js';
import type { Observed } from './plan.js';
import type { Held } from './record.js';
import { device } from './testing.js';

const [hub, laptop, old, other] = [1, 2, 3, 4].map(device) as [string, string, string, string];
const declared: Declaration = {
  accounts: { dev: { [hub]: 'hub', [laptop]: 'laptop' } },
  address: 'node-b',
  connectAs: 'ops',
  default: 'dev',
  os: 'linux',
};
const seen = (file: string | null, more: Partial<Extract<Observed, { file: unknown }>> = {}) => ({
  file,
  home: '/home/dev',
  loose: [],
  mode: file === null ? null : '600',
  remoteLogin: null,
  uid: 1001,
  ...more,
});
const lines = (...keys: string[]) => keys.map((key) => `${key}\n`).join('');
const managed = (name: string, login: 'works' | 'refused' | null = null) =>
  ({ device: name, login, state: 'managed' }) as const;

function plan(
  observed: Observed,
  held: Held = {},
  change: Partial<Declaration> = {},
  local: { inUse?: string; testable?: string[] } = {},
) {
  const accounts = planAccounts({
    declared: { ...declared, ...change },
    held,
    inUse: local.inUse ?? null,
    observed: { dev: observed, ops: observed },
    testable: new Set(local.testable ?? [hub]),
  });
  return {
    actions: Object.fromEntries(
      accounts.flatMap(({ account, steps }) =>
        steps.map((step) => [`${account}/${step.device}`, step.action]),
      ),
    ),
    unmanaged: accounts.flatMap((entry) => entry.unmanaged.map(({ comment }) => comment)),
    warnings: accounts.flatMap((entry) => entry.warnings),
  };
}

test('approved keys are added or taken over, and other keys are only listed', () => {
  expect(plan(seen(`${lines(hub)}${other} someone\n`))).toEqual({
    actions: { 'dev/hub': 'manage', 'dev/laptop': 'add' },
    unmanaged: ['someone'],
    warnings: [],
  });
});

test('nothing is left to do once every approved key is managed and present', () => {
  const held = { dev: { [hub]: managed('hub'), [laptop]: managed('laptop') } };
  expect(plan(seen(lines(hub, laptop)), held).actions).toEqual({
    'dev/hub': null,
    'dev/laptop': null,
  });
  expect(plan(seen(lines(hub)), held).actions['dev/laptop']).toBe('add');
});

test('only keys on record are removed or forgotten when approval ends', () => {
  const accounts = { dev: { [hub]: 'hub' } };
  const held = {
    dev: { [laptop]: managed('laptop'), [old]: { ...managed('gone'), state: 'possible' as const } },
  };
  expect(plan(seen(lines(hub, laptop, other)), held, { accounts }).actions).toEqual({
    'dev/gone': 'forget',
    'dev/hub': 'manage',
    'dev/laptop': 'remove',
  });
  expect(plan(seen(lines(hub, old)), held, { accounts }).actions['dev/gone']).toBe('remove');
});

test('dropping an account withdraws its devices, including the starting login once listed', () => {
  const accounts = { dev: {} };
  const held = { ops: { [hub]: managed('hub') } };
  expect(plan(seen(lines(hub)), held, { accounts }).actions).toEqual({ 'ops/hub': 'remove' });
  expect(plan(seen(lines(hub)), {}, { accounts }).actions).toEqual({});
});

test('a blocked account has a reason and no steps', () => {
  const [entry] = planAccounts({
    declared,
    held: { dev: { [old]: managed('old') } },
    inUse: null,
    observed: { dev: { blocked: 'The account does not exist.' } },
    testable: new Set(),
  });
  expect(entry).toEqual({
    account: 'dev',
    blocked: 'The account does not exist.',
    steps: [],
    unmanaged: [],
    warnings: [],
  });
});

const only = (key: string, name: string) => ({ accounts: { dev: { [key]: name } } });
test.each([
  [
    'leaves no keys',
    /no keys/u,
    plan(seen(lines(hub)), { dev: { [hub]: managed('hub') } }, { accounts: { dev: {} } }),
  ],
  [
    'leaves only refused keys',
    /refused/u,
    plan(
      seen(lines(hub, old)),
      { dev: { [hub]: managed('hub', 'refused'), [old]: managed('old') } },
      only(hub, 'hub'),
    ),
  ],
  [
    'takes the key in use',
    /this command is using/u,
    plan(
      seen(lines(hub, other)),
      { ops: { [hub]: managed('hub') } },
      { accounts: { dev: {} } },
      { inUse: hub },
    ),
  ],
  [
    'follows a replacement that was refused',
    /new key of hub/u,
    plan(
      seen(lines(hub, old, other)),
      { dev: { [hub]: managed('hub', 'refused'), [old]: managed('hub') } },
      only(hub, 'hub'),
    ),
  ],
  [
    'follows a replacement that cannot be tested here',
    /cannot be tested/u,
    plan(seen(lines(old, other)), { dev: { [old]: managed('laptop') } }, only(laptop, 'laptop')),
  ],
])('a removal that %s warns', (_, message, { warnings }) => {
  expect(warnings).toEqual([expect.stringMatching(message)]);
});

test.each([
  ['a home others can write', { loose: ['home'] }, /home directory/u],
  ['a key folder others can write', { loose: ['folder'] }, /\.ssh/u],
  ['a key file others can write', { loose: ['file'] }, /unmanaged/u],
  ['an account Remote Login leaves out', { remoteLogin: 'denied' }, /Remote Login/u],
  ['a Remote Login check without an answer', { remoteLogin: 'unknown' }, /Remote Login/u],
] as const)('%s warns', (_, change, message) => {
  expect(
    plan(seen(lines(hub), { ...change, loose: [...('loose' in change ? change.loose : [])] }))
      .warnings,
  ).toEqual([expect.stringMatching(message)]);
});
