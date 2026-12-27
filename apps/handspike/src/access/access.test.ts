import { appendFileSync, chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';
import type { Attempt, Plan } from './record.js';
import { makeNode } from './testing.js';

let node: ReturnType<typeof makeNode>;
beforeEach(() => {
  node = makeNode();
  node.write('ops', `${node.keys.hub} mine\n`);
});

const actions = (plan: Plan) =>
  Object.fromEntries(
    plan.accounts.flatMap(({ steps }) =>
      steps.map(({ account, action, device }) => [`${account}/${device}`, action]),
    ),
  );
const results = (attempt: Attempt) =>
  Object.fromEntries(
    attempt.steps.map(({ account, device, login, outcome }) => [
      `${account}/${device}`,
      [outcome, login],
    ]),
  );
const accountOf = (plan: Plan, name: string) =>
  plan.accounts.find(({ account }) => account === name)!;

test('approved devices are installed, tested where this machine can, and then left alone', async () => {
  node.write('dev', `# team\n${node.keys.desktop} someone`);
  const plan = await node.plan();
  expect(actions(plan)).toEqual({ 'dev/hub': 'add', 'dev/laptop': 'add', 'ops/hub': 'manage' });
  expect(accountOf(plan, 'dev').unmanaged).toEqual([
    { comment: 'someone', fingerprint: expect.stringMatching(/^SHA256:/u), type: 'ssh-ed25519' },
  ]);
  expect(node.read('dev')).not.toContain(node.keys.hub);

  const attempt = await node.apply(plan);
  expect(attempt.outcome).toBe('verified');
  expect(results(attempt)).toEqual({
    'dev/hub': ['verified', 'works'],
    'dev/laptop': ['verified', 'not-tested'],
    'ops/hub': ['verified', 'works'],
  });
  expect(node.read('dev')).toBe(
    `# team\n${node.keys.desktop} someone\n${node.keys.hub} handspike:hub\n${node.keys.laptop} handspike:laptop\n`,
  );
  expect(node.read('ops')).toBe(`${node.keys.hub} mine\n`);
  expect(node.read('web')).toBeNull();
  expect([node.mode('dev'), node.stray('dev')]).toEqual(['600', []]);

  const again = await node.plan();
  expect(again.planId).toBeNull();
  expect(actions(again)).toEqual({ 'dev/hub': null, 'dev/laptop': null, 'ops/hub': null });
  expect(again.last).toEqual(attempt);
});

test('dropping a device removes its key from that account and nothing else', async () => {
  node.write('dev', `${node.keys.desktop} someone\n`);
  await node.apply(await node.plan());
  node.ssh.accounts = { dev: ['hub'], ops: ['hub'] };
  const plan = await node.plan();
  expect(actions(plan)).toEqual({ 'dev/hub': null, 'dev/laptop': 'remove', 'ops/hub': null });
  const attempt = await node.apply(plan);
  expect([attempt.outcome, results(attempt)['dev/laptop']]).toEqual([
    'verified',
    ['verified', null],
  ]);
  expect(node.read('dev')).toBe(`${node.keys.desktop} someone\n${node.keys.hub} handspike:hub\n`);
});

test('the last key of an account goes once its warning is accepted', async () => {
  node.ssh.accounts = { dev: ['hub'] };
  await node.apply(await node.plan());
  node.ssh.accounts = { dev: [] };
  const plan = await node.plan();
  expect(accountOf(plan, 'dev').warnings).toEqual([expect.stringContaining('no keys')]);
  expect((await node.apply(plan)).outcome).toBe('verified');
  expect(node.read('dev')).toBe('');
  expect(node.read('ops')).toBe(`${node.keys.hub} mine\n`);
});

test('the sudo password goes only to the prompt and stays nowhere', async () => {
  const password = 'synthetic violet lamp 7';
  node.password = password;
  const plan = await node.run(['plan', '--node', 'node-b'], password);
  const { planId } = JSON.parse(plan.stdout) as Plan;
  const applied = await node.run(['apply', '--plan', planId!], password);
  expect((JSON.parse(applied.stdout) as Attempt).outcome).toBe('verified');
  expect(new Set(node.received)).toEqual(new Set([password]));
  const { record, temporary } = node.leftBehind();
  const everything = JSON.stringify([plan, applied, node.calls, record, node.read('dev')]);
  expect(everything).not.toContain('violet');
  expect(temporary).toEqual([]);
});

test('a Node whose sudo does not ask never receives the password', async () => {
  expect((await node.apply(await node.plan('unneeded'), 'unneeded')).outcome).toBe('verified');
  expect(node.received).toEqual([]);
  expect(node.read('dev')).not.toContain('unneeded');
});

test('a refused password is sent once and blocks only the accounts that need it', async () => {
  node.password = 'right';
  node.ssh.accounts = { dev: ['hub'], ops: ['hub'], web: ['hub'] };
  const plan = await node.plan('wrong');
  expect(node.received).toEqual(['wrong']);
  expect(plan.accounts.map(({ account, blocked }) => [account, blocked])).toEqual([
    ['dev', 'sudo refused the password.'],
    ['ops', null],
    ['web', 'sudo refused the password.'],
  ]);
  const without = await node.plan();
  expect(accountOf(without, 'dev').blocked).toContain('--sudo-password-stdin');
  expect(node.received).toEqual(['wrong']);
});

test('a missing or forbidden account is reported while the others go ahead', async () => {
  node.sudoFor = ['web'];
  node.ssh.accounts = { dev: ['hub'], ghost: ['hub'], web: ['hub'] };
  const plan = await node.plan();
  expect(accountOf(plan, 'ghost').blocked).toBe('The account does not exist.');
  expect(accountOf(plan, 'dev').blocked).toBe('sudo does not let ops act as dev.');
  const attempt = await node.apply(plan);
  expect(attempt.outcome).toBe('partial');
  expect(attempt.blocked.map(({ account }) => account)).toEqual(['dev', 'ghost']);
  expect(results(attempt)).toEqual({ 'web/hub': ['verified', 'works'] });
});

test('a symbolic link blocks an account', async () => {
  mkdirSync(join(node.home('dev'), 'elsewhere'));
  symlinkSync('elsewhere', join(node.home('dev'), '.ssh'));
  expect(accountOf(await node.plan(), 'dev').blocked).toContain('symbolic link');
});

test('an untrusted host key ends the command before anything is sent', async () => {
  node.trusted = false;
  node.password = 'secret';
  const { code, stderr, stdout } = await node.run(['plan', '--node', 'node-b'], 'secret');
  expect(code).not.toBe(0);
  expect(stdout).toBe('');
  expect(stderr).toContain('known_hosts');
  expect([node.scripts, node.received]).toEqual([0, []]);
});

test('another trusted machine at the address makes a plan stale before a password is sent', async () => {
  node.password = 'secret';
  const plan = await node.plan('secret');
  const before = [node.scripts, node.received.length];
  node.hostKey = `SHA256:${'b'.repeat(43)}`;
  const attempt = await node.apply(plan, 'secret');
  expect([attempt.outcome, attempt.reason]).toEqual(['stale', expect.stringContaining('host key')]);
  expect([node.scripts, node.received.length]).toEqual(before);
});

test.each([
  [
    'the key file',
    () => {
      node.write('dev', `${node.keys.desktop}\n`);
    },
  ],
  [
    'the declaration',
    () => {
      node.ssh.default = 'ops';
    },
  ],
  [
    'the permissions',
    () => {
      chmodSync(node.home('dev'), 0o777);
    },
  ],
  [
    'the grant of sudo',
    () => {
      node.sudoFor = [];
    },
  ],
])('a change of %s after the plan makes it stale, and nothing is written', async (_, change) => {
  const plan = await node.plan();
  change();
  const before = node.read('dev');
  const attempt = await node.apply(plan);
  expect(attempt.outcome).toBe('stale');
  expect(attempt.steps.every(({ outcome }) => outcome === 'unattempted')).toBe(true);
  expect(node.read('dev')).toBe(before);
  await expect(node.apply(plan)).rejects.toThrow(/Make a new plan/u);
});

test('a plan is used once, and a newer plan replaces it', async () => {
  const first = await node.plan();
  const second = await node.plan();
  await expect(node.apply(first)).rejects.toThrow(/Make a new plan/u);
  await node.apply(second);
  await expect(node.apply(second)).rejects.toThrow(/Make a new plan/u);
});

test('a write that breaks a working login is undone with its old mode', async () => {
  const before = `${node.keys.hub} mine\n`;
  node.write('dev', before, 0o640);
  const plan = await node.plan();
  node.refuses = (account) => account === 'dev' && (node.read('dev') ?? '').includes('handspike:');
  const attempt = await node.apply(plan);
  expect(attempt.outcome).toBe('partial');
  expect(results(attempt)['dev/laptop']).toEqual(['undone', null]);
  expect(attempt.reason).toContain('put back');
  expect([node.read('dev'), node.mode('dev')]).toEqual([before, '640']);
  // The key is no longer there, so nothing about it stays on record.
  node.ssh.accounts = { dev: ['hub'], ops: ['hub'] };
  expect(actions(await node.plan())).toEqual({ 'dev/hub': null, 'ops/hub': null });
});

test('a key left by a lost connection is still offered for removal', async () => {
  node.ssh.accounts = { dev: ['laptop'], web: ['laptop'] };
  const plan = await node.plan();
  node.loseAfterWrite = true;
  const attempt = await node.apply(plan);
  expect(attempt.outcome).toBe('uncertain');
  expect(results(attempt)).toEqual({
    'dev/laptop': ['uncertain', null],
    'web/laptop': ['unattempted', null],
  });
  Object.assign(node, { loseAfterWrite: false, lost: false });
  expect(node.read('dev')).toContain(node.keys.laptop);
  node.ssh.accounts = { dev: [] };
  const next = await node.plan();
  expect(actions(next)).toEqual({ 'dev/laptop': 'remove' });
  await node.apply(next);
  expect(node.read('dev')).toBe('');
});

test('a refused replacement keeps the old key, and the next plan says what removal would cost', async () => {
  node.devices = { ...node.devices, hub: node.keys.desktop };
  node.ssh.accounts = { dev: ['hub'] };
  await node.apply(await node.plan());
  node.devices = { ...node.devices, hub: node.keys.hub };
  node.refuses = (account) => account === 'dev';
  const attempt = await node.apply(await node.plan());
  expect(attempt.outcome).toBe('partial');
  expect(attempt.steps.map(({ action, login, outcome }) => [action, outcome, login])).toEqual([
    ['add', 'verified', 'refused'],
    ['remove', 'unattempted', null],
  ]);
  expect(node.read('dev')).toContain(node.keys.desktop);
  const next = await node.plan();
  expect(accountOf(next, 'dev').steps.map(({ action }) => action)).toEqual([null, 'remove']);
  expect(accountOf(next, 'dev').warnings.join(' ')).toContain('new key of hub failed');
});

test('a file that another program changes during an apply is not overwritten', async () => {
  node.write('dev', '');
  const plan = await node.plan();
  node.beforeWrite = (account) => {
    if (account === 'dev') {
      appendFileSync(
        join(node.home('dev'), '.ssh/authorized_keys'),
        `${node.keys.desktop} rescue\n`,
      );
    }
  };
  const attempt = await node.apply(plan);
  expect(results(attempt)['dev/hub']).toEqual(['failed', null]);
  expect(node.read('dev')).toBe(`${node.keys.desktop} rescue\n`);
  expect(node.stray('dev')).toEqual([]);
});

test('Remote Login on a Mac is checked for each account', async () => {
  node.os = 'darwin';
  expect(accountOf(await node.plan(), 'dev').warnings).toEqual([]);
  node.admitted = 'ops';
  const plan = await node.plan();
  expect(accountOf(plan, 'dev').warnings).toEqual([expect.stringContaining('Remote Login')]);
  expect(accountOf(plan, 'ops').warnings).toEqual([]);
});

test('comments of unmanaged keys are shown and never kept', async () => {
  node.write('dev', `${node.keys.desktop} someone@example.com\n`);
  expect(accountOf(await node.plan(), 'dev').unmanaged[0]?.comment).toBe('someone@example.com');
  expect(node.leftBehind().record).not.toContain('someone');
});

test('a directory that is not a private Hub directory is refused and left empty', async () => {
  rmSync(join(node.hub, 'identity.json'));
  const { code, stderr } = await node.run(['plan', '--node', 'node-b']);
  expect(code).not.toBe(0);
  expect(stderr).toContain('existing Hub');
  expect(readdirSync(node.hub)).toEqual([]);
});

const request = (id: number, method: string, params: object) =>
  `${JSON.stringify({ id, jsonrpc: '2.0', method, params })}\n`;

test('access commands are not offered over MCP', async () => {
  const mock = mockProcess({
    argv: ['mcp'],
    stdin:
      request(1, 'initialize', {
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
        protocolVersion: '2025-06-18',
      }) + request(2, 'tools/list', {}),
  });
  await handspike.run({ process: mock });
  expect(mock.stdout.text).toContain('"inventory"');
  expect(mock.stdout.text).not.toContain('access');
});
