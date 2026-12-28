import { appendFileSync, chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { mockProcess } from '@loomcli/testing';
import { beforeEach, expect, test } from 'vite-plus/test';

import { handspike } from '../application.js';
import type { Attempt, Plan } from './record.js';
import { device as publicKey, makeNode, tunnels } from './testing.js';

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

test('a login is tested with the host key that known_hosts trusts, not the one ssh prefers', async () => {
  node.hostKeyType = 'ecdsa-sha2-nistp256';
  const attempt = await node.apply(await node.plan());
  expect(attempt.outcome).toBe('verified');
  expect(results(attempt)).toMatchObject({
    'dev/hub': ['verified', 'works'],
    'ops/hub': ['verified', 'works'],
  });
});

test('a login is tested where the trusted RSA key signs with another algorithm', async () => {
  node.hostKeyType = 'ssh-rsa';
  node.hostKeyAlgorithms = (account) => [account === 'dev' ? 'rsa-sha2-256' : 'rsa-sha2-512'];
  expect(results(await node.apply(await node.plan()))).toMatchObject({
    'dev/hub': ['verified', 'works'],
    'ops/hub': ['verified', 'works'],
  });
});

test('a login is tested on a machine that presents a certificate for its host key', async () => {
  node.hostCertificate = true;
  expect(results(await node.apply(await node.plan()))).toMatchObject({
    'dev/hub': ['verified', 'works'],
    'ops/hub': ['verified', 'works'],
  });
});

test('a login that meets another host key than the first connection proves nothing', async () => {
  const plan = await node.plan();
  node.beforeWrite = () => {
    node.says = [`debug1: Server host key: ssh-ed25519 ${node.hostKey}`];
    node.hostKey = `SHA256:${'b'.repeat(43)}`;
  };
  expect(results(await node.apply(plan))).toMatchObject({ 'dev/hub': ['verified', 'no-answer'] });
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

test.each(Object.keys(tunnels) as (keyof typeof tunnels)[])(
  'an operator who keeps %s for a tunnel gets the same plan and apply, and nothing stays open',
  async (tunnel) => {
    node.tunnel = tunnel;
    const plan = await node.plan();
    expect(actions(plan)).toEqual({ 'dev/hub': 'add', 'dev/laptop': 'add', 'ops/hub': 'manage' });
    const attempt = await node.apply(plan);
    expect([attempt.outcome, results(attempt)]).toEqual([
      'verified',
      {
        'dev/hub': ['verified', 'works'],
        'dev/laptop': ['verified', 'not-tested'],
        'ops/hub': ['verified', 'works'],
      },
    ]);
    expect([node.opened, node.open.size]).toEqual([2, 0]);
  },
);

test('a command that fails partway leaves no connection open, whatever the settings', async () => {
  node.tunnel = 'ForkAfterAuthentication';
  node.declaredOs = 'darwin';
  await expect(node.plan()).rejects.toThrow(/not the os/u);
  expect([node.opened, node.open.size]).toEqual([1, 0]);
});

test.each(Object.keys(tunnels))(
  'an ssh too old to know %s is refused before any connection',
  async (option) => {
    node.missing = option;
    const { code, stderr } = await node.run(['plan', '--node', 'node-b']);
    expect(code).not.toBe(0);
    expect(stderr).toContain('OpenSSH 8.7 or later');
    expect(node.calls.filter((args) => !args.includes('-G'))).toEqual([]);
  },
);

// What ssh logs before it says why, some of it only in some versions.
const preamble = ['OpenSSH_9.9p2, LibreSSL 3.3.6', 'debug1: Reading configuration data /x/config'];
const failed = async (log: string[], killed = false) => {
  node.failure = { killed, log: [...preamble, ...log] };
  const { code, stderr } = await node.run(['plan', '--node', 'node-b']);
  expect(code).not.toBe(0);
  expect(node.leftBehind().temporary).toEqual([]);
  return stderr;
};

test.each([
  [
    ['ssh: connect to host node-b.example.com port 22: Connection refused'],
    'Check its address',
    'ssh: connect to host node-b.example.com port 22: Connection refused',
  ],
  [
    [
      'Load key "/x/keys/hub": invalid format',
      'debug1: No more authentication methods to try.',
      'ops@node-b.example.com: Permission denied (publickey).',
    ],
    'refused the starting login',
    'ops@node-b.example.com: Permission denied (publickey).',
  ],
  [
    ['No ED25519 host key is known for node-b.example.com', 'Host key verification failed.'],
    'known_hosts',
    'Host key verification failed.',
  ],
  [
    ['Connection closed by UNKNOWN port 65535', 'debug1: the last line can be one for debugging'],
    'Check its address',
    'Connection closed by UNKNOWN port 65535',
  ],
  [
    [
      'debug1: Remote protocol version 2.0, remote software version x Host key verification failed',
      'Connection closed by 192.0.2.10 port 22',
    ],
    'Check its address',
    'Connection closed by 192.0.2.10 port 22',
  ],
])('a connection that fails with %j says what to check and why', async (log, check, reason) => {
  const stderr = await failed(log);
  expect(stderr).toContain(check);
  expect(stderr).toMatch(new RegExp(`SSH said: ${RegExp.escape(reason)}\\s*$`, 'u'));
});

test.each([
  ['nothing but its version', [], false],
  ['only lines for debugging', ['debug1: Executing proxy command: exec x --token violet'], false],
  ['a prompt from the Node when it was stopped', ['Old password was violet'], true],
  ['a command from its settings', ["command 'check --token violet' exited abnormally"], false],
  ['the data of a key', [`violet ${publicKey(9)}`], false],
])('an ssh that logged %s is given no reason', async (_, log, killed) => {
  const stderr = await failed(log, killed);
  expect(stderr).toContain('Cannot open an SSH connection to node-b');
  expect(stderr).not.toMatch(/SSH said|violet/u);
});

test.each([
  [
    'the Node sends when it disconnects',
    [
      'Received disconnect from 192.0.2.10 port 22:2: no entry for violet\nviolet',
      'Disconnected from 192.0.2.10 port 22',
    ],
    'Received disconnect from 192.0.2.10 port 22:2',
  ],
  [
    'ssh quotes from its settings',
    ["/x/config line 7: Bad port 'violet'.", '/x/config: terminating, 1 bad configuration options'],
    '/x/config line 7',
  ],
])('text that %s is left out of the reason', async (_, log, reason) => {
  const stderr = await failed(log);
  expect(stderr).toMatch(new RegExp(`SSH said: ${RegExp.escape(reason)}\\s*$`, 'u'));
  expect(stderr).not.toContain('violet');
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

test.each([
  [
    'user ID',
    () => {
      node.uids = { dev: 2001 };
    },
  ],
  [
    'home directory',
    () => {
      node.homes = { dev: 'web' };
    },
  ],
])('an account whose %s changes before the write gets nothing', async (_, change) => {
  node.ssh.accounts = { dev: ['laptop'] };
  const plan = await node.plan();
  node.beforeWrite = change;
  const attempt = await node.apply(plan);
  expect([attempt.outcome, results(attempt)]).toEqual([
    'failed',
    { 'dev/laptop': ['failed', null] },
  ]);
  expect(attempt.reason).toContain('not the one that was planned');
  expect([node.read('dev'), node.read('web')]).toEqual([null, null]);
});

test.each([
  ['the starting login', 'ops'],
  ['another account', 'dev'],
])(
  'a key that only the agent named for %s holds is tested through that agent',
  async (_, owner) => {
    node.agent = ['desktop'];
    node.agentOf = (account) => (account === owner ? '/agent' : 'none');
    node.devices = { desktop: node.keys.desktop };
    node.ssh.accounts = { dev: ['desktop'], web: ['desktop'] };
    const attempt = await node.apply(await node.plan());
    expect(results(attempt)).toEqual({
      'dev/desktop': ['verified', 'works'],
      'web/desktop': ['verified', 'works'],
    });
  },
);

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

test('a replacement that the Node refuses never costs the old key, whichever ssh offers first', async () => {
  node.configured = () => [node.identity, `${node.identity}-2`];
  node.agent = ['desktop'];
  node.devices = { hub: node.keys.desktop };
  node.ssh.accounts = { dev: ['hub'] };
  await node.apply(await node.plan());
  node.devices = { hub: node.keys.hub };
  node.refuses = (_, key) => key === node.keys.hub;
  const attempt = await node.apply(await node.plan());
  expect(attempt.outcome).toBe('partial');
  expect(attempt.steps.map(({ login, outcome }) => [outcome, login])).toEqual([
    ['verified', 'refused'],
    ['unattempted', null],
  ]);
  expect(node.read('dev')).toContain(node.keys.desktop);
});

test('a second key of this machine is added beside a first one', async () => {
  node.configured = () => [node.identity, `${node.identity}-2`];
  node.agent = ['desktop'];
  node.devices = { desktop: node.keys.desktop, hub: node.keys.hub };
  node.write('dev', `${node.keys.hub}\n`);
  node.ssh.accounts = { dev: ['hub', 'desktop'] };
  const attempt = await node.apply(await node.plan());
  expect([attempt.outcome, results(attempt)]).toEqual([
    'verified',
    { 'dev/desktop': ['verified', 'works'], 'dev/hub': ['verified', 'works'] },
  ]);
});

test('a new key that worked is tested again after the old one goes', async () => {
  node.devices = { hub: node.keys.desktop };
  node.ssh.accounts = { dev: ['hub'] };
  await node.apply(await node.plan());
  node.devices = { hub: node.keys.hub };
  node.refuses = () => !(node.read('dev') ?? '').includes(node.keys.desktop);
  const attempt = await node.apply(await node.plan());
  expect(attempt.steps.map(({ outcome }) => outcome)).toEqual(['verified', 'undone']);
  expect(node.read('dev')).toContain(node.keys.desktop);
});

test('a Node that drops connections for a while does not undo a good change', async () => {
  node.write('dev', `${node.keys.hub}\n`);
  node.ssh.accounts = { dev: ['hub', 'laptop'] };
  const plan = await node.plan();
  node.beforeWrite = () => {
    node.silent = 4;
  };
  const attempt = await node.apply(plan);
  expect([attempt.outcome, results(attempt)['dev/laptop']]).toEqual([
    'verified',
    ['verified', 'not-tested'],
  ]);
});

test('a login with a certificate says nothing about the installed key', async () => {
  node.certified = true;
  node.refuses = () => true;
  node.ssh.accounts = { dev: ['hub'] };
  const attempt = await node.apply(await node.plan());
  expect(results(attempt)).toEqual({ 'dev/hub': ['verified', 'refused'] });
});

test('an accepted key on an account that runs no commands is not called refused', async () => {
  node.mute = ['dev'];
  node.ssh.accounts = { dev: ['hub'] };
  const attempt = await node.apply(await node.plan());
  expect(results(attempt)).toEqual({ 'dev/hub': ['verified', 'no-answer'] });
});

test('a login that was already broken is reported, and does not stop the rest', async () => {
  node.ssh.accounts = { dev: ['hub', 'laptop'] };
  await node.apply(await node.plan());
  node.ssh.accounts = { dev: ['hub'] };
  const plan = await node.plan();
  node.refuses = () => true;
  const attempt = await node.apply(plan);
  expect([attempt.outcome, results(attempt)]).toEqual([
    'partial',
    { 'dev/hub': ['unattempted', null], 'dev/laptop': ['verified', null] },
  ]);
  expect(attempt.reason).toContain('the key of hub already failed');
});

test.each([
  [
    'a token and a variable',
    (path: string) => path.replace(/identity$/u, ['%r-$', '{KIND}%%'].join('')),
  ],
  ['settings for one account', (path: string) => path],
])('keys configured through %s are found and tested', async (name, write) => {
  const path = join(dirname(node.identity), 'dev-key%');
  node.addKey(path, node.keys.hub);
  node.env = { KIND: 'key' };
  node.configured = (account) => {
    if (name === 'settings for one account') {
      return account === 'dev' ? [node.identity] : [];
    }
    return [write(node.identity)];
  };
  node.ssh.accounts = { dev: ['hub'] };
  expect(results(await node.apply(await node.plan()))).toEqual({
    'dev/hub': ['verified', 'works'],
  });
});

test('a shell that echoes its commands never draws out the password', async () => {
  node.traces = true;
  await node.plan('secret');
  expect(node.scriptStarts.every((line) => line === '{')).toBe(true);
});

test('a refused password is sent once even when sudo asks only once', async () => {
  Object.assign(node, { password: 'right', tries: 1 });
  node.ssh.accounts = { dev: ['hub'], web: ['hub'] };
  const plan = await node.plan('wrong');
  expect(node.received).toEqual(['wrong']);
  expect(plan.accounts.map(({ blocked }) => blocked)).toEqual([
    'sudo refused the password.',
    'sudo refused the password.',
  ]);
});

test('settings that print other fingerprints change nothing', async () => {
  node.fingerprints = 'MD5';
  expect((await node.apply(await node.plan())).outcome).toBe('verified');
});

test('another trusted machine is noticed before the operator could log in to it', async () => {
  const plan = await node.plan();
  node.opened = 0;
  node.hostKey = `SHA256:${'b'.repeat(43)}`;
  expect((await node.apply(plan)).outcome).toBe('stale');
  expect(node.opened).toBe(0);
});

test.each([
  ['shows the planned key without proving it, then another trusted one', [true]],
  ['shows another trusted key, then the planned one without proving it', [false, true]],
])('a machine that %s gets no login, and the plan is stale', async (_, bluffs) => {
  const plan = await node.plan();
  const other = `SHA256:${'b'.repeat(43)}`;
  const before = [node.scripts, node.read('dev'), node.read('ops')];
  node.opened = 0;
  node.bluffs = bluffs.map((planned) => (planned ? plan.hostKey : other));
  node.hostKey = other;
  const attempt = await node.apply(plan);
  expect([attempt.outcome, attempt.reason]).toEqual([
    'stale',
    'The host key is not the one the plan was made with. Plan again.',
  ]);
  expect(node.opened).toBe(0);
  expect([node.scripts, node.read('dev'), node.read('ops')]).toEqual(before);
});

test.each([true, false])(
  'a machine with another key cannot hide it behind a line in the log (trusted: %s)',
  async (trusted) => {
    const plan = await node.plan();
    node.opened = 0;
    node.trusted = trusted;
    node.says = ['debug1: SSH2_MSG_NEWKEYS sent'];
    node.hostKey = `SHA256:${'b'.repeat(43)}`;
    const { stderr, stdout } = await node.run(['apply', '--plan', plan.planId ?? '']);
    expect(node.opened).toBe(0);
    expect(trusted ? stdout : stderr).toContain(
      trusted ? 'The host key is not the one the plan was made with.' : 'ssh-keygen -F',
    );
  },
);

test('an untrusted key is named as such although the machine shows it only once', async () => {
  const plan = await node.plan();
  node.opened = 0;
  node.trusted = false;
  node.hostKey = `SHA256:${'b'.repeat(43)}`;
  node.bluffs = [undefined, null];
  const { code, stderr } = await node.run(['apply', '--plan', plan.planId ?? '']);
  expect([code === 0, node.opened]).toEqual([false, 0]);
  expect(stderr).toContain('ssh-keygen -F node-b.example.com');
});

test('a machine that never proves the planned key it shows gets no login, and no other key is claimed', async () => {
  const plan = await node.plan();
  node.opened = 0;
  node.bluffs = Array.from({ length: 5 }, () => plan.hostKey);
  const { code, stderr, stdout } = await node.run(['apply', '--plan', plan.planId ?? '']);
  expect([code === 0, stdout, node.opened]).toEqual([false, '', 0]);
  expect(stderr).toContain('Cannot open an SSH connection to node-b');
  expect(stderr).toMatch(/incorrect signature\s*$/u);
  node.bluffs = [];
  expect((await node.apply(plan)).outcome).toBe('verified');
});

test.each([
  ['the planned key, no longer trusted', 'a', 0],
  ['another key', 'b', 0],
  ['another key, after it showed the planned one', 'b', 1],
])(
  'an apply that meets an untrusted machine with %s says how to check it',
  async (_, key, shown) => {
    const plan = await node.plan();
    node.opened = 0;
    node.trusted = false;
    node.bluffs = Array.from({ length: shown }, () => plan.hostKey);
    node.hostKey = `SHA256:${key.repeat(43)}`;
    const { code, stderr, stdout } = await node.run(['apply', '--plan', plan.planId ?? '']);
    expect([code === 0, stdout, node.opened]).toEqual([false, '', 0]);
    expect(stderr).toContain('ssh-keygen -F node-b.example.com');
    expect(stderr).toMatch(/SSH said: Host key verification failed\.\s*$/u);
  },
);

test.each([
  ['its ssh part is gone', { ssh: undefined }],
  ['its os is different', { declaredOs: 'darwin' }],
  ['a device is unknown', { devices: {} }],
])('a plan whose definition changed so that %s is stale and spent', async (_, change) => {
  const plan = await node.plan();
  const before = { declaredOs: undefined, devices: node.devices, ssh: node.ssh };
  Object.assign(node, change);
  const attempt = await node.apply(plan);
  expect([attempt.outcome, attempt.reason]).toEqual([
    'stale',
    expect.stringMatching(/plan again/iu),
  ]);
  Object.assign(node, before);
  await expect(node.apply(plan)).rejects.toThrow(/Make a new plan/u);
});

test('a cancelled apply finishes the change it is making, and its undo, and starts no other', async () => {
  node.write('dev', `${node.keys.hub}\n`);
  node.ssh.accounts = { dev: ['hub', 'laptop'], web: ['laptop'] };
  const plan = await node.plan();
  const controller = new AbortController();
  node.beforeWrite = () => {
    controller.abort();
  };
  node.refuses = (account) => account === 'dev' && (node.read('dev') ?? '').includes('handspike:');
  await node.run(['apply', '--plan', plan.planId ?? ''], undefined, controller.signal);
  expect([node.read('dev'), node.read('web')]).toEqual([`${node.keys.hub}\n`, null]);
  const { last } = await node.plan();
  expect(results(last!)).toEqual({
    'dev/hub': ['verified', 'works'],
    'dev/laptop': ['undone', null],
    'web/laptop': ['unattempted', null],
  });
  expect(node.leftBehind().temporary).toEqual([]);
});

const endings = [
  ['a second Ctrl-C', ['SIGINT', 'SIGINT'], 'SIGINT'],
  ['a second SIGTERM', ['SIGTERM', 'SIGTERM'], 'SIGTERM'],
  ['a shutdown without time to finish', ['SIGQUIT'], 'SIGQUIT'],
] as const;

/** Waits for a command that a signal ends, and for what it leaves to finish without it. */
async function expectNothingLeft(endedBy: string) {
  await expect.poll(() => node.endedBy()).toBe(endedBy);
  await expect.poll(() => [...node.open]).toEqual([]);
  await expect.poll(() => node.leftBehind().temporary).toEqual([]);
}

test.each(endings)(
  '%s leaves no connection that is still logging in',
  async (_, signals, endedBy) => {
    node.whileConnecting = (stage) => {
      if (stage === 'login') {
        signals.forEach((name) => node.signal?.(name));
      }
    };
    void node.run(['plan', '--node', 'node-b']);
    await expectNothingLeft(endedBy);
    expect(node.opened).toBe(0);
  },
);

test.each(endings)(
  '%s leaves no connection that opened just before it',
  async (_, signals, endedBy) => {
    node.whileConnecting = (stage) => {
      if (stage === 'open') {
        signals.forEach((name) => node.signal?.(name));
      }
    };
    void node.run(['plan', '--node', 'node-b']);
    await expectNothingLeft(endedBy);
    expect(node.opened).toBe(1);
  },
);

test.each(endings)('%s during a write leaves no connection', async (_, signals, endedBy) => {
  const plan = await node.plan();
  node.beforeWrite = () => {
    signals.forEach((name) => node.signal?.(name));
  };
  void node.run(['apply', '--plan', plan.planId ?? '']);
  await expectNothingLeft(endedBy);
});

test.each(endings)(
  '%s while the host key is read leaves nothing behind',
  async (_, signals, endedBy) => {
    const plan = await node.plan();
    const { opened } = node;
    node.hostKey = `SHA256:${'b'.repeat(43)}`;
    node.whileConnecting = (stage) => {
      if (stage === 'host-key') {
        signals.forEach((name) => node.signal?.(name));
      }
    };
    void node.run(['apply', '--plan', plan.planId ?? '']);
    await expectNothingLeft(endedBy);
    expect(node.opened).toBe(opened);
  },
);

test('one Ctrl-C closes the connection once, as an ordinary end does', async () => {
  node.whileConnecting = (stage) => {
    if (stage === 'open') {
      node.signal?.('SIGINT');
    }
  };
  expect((await node.run(['plan', '--node', 'node-b'])).code).toBe(130);
  await expectNothingLeft('SIGINT');
  expect(node.calls.filter((args) => args.includes('-O'))).toHaveLength(1);
  expect(node.detached).toBe(0);
});

test('an account named like a built-in property is kept on record', async () => {
  node.ssh.accounts = { constructor: ['laptop'], dev: [] };
  expect((await node.apply(await node.plan())).outcome).toBe('verified');
  expect(node.leftBehind().record).toContain('"constructor":{');
  node.ssh.accounts = { dev: [] };
  expect(actions(await node.plan())).toEqual({ 'constructor/laptop': 'remove' });
});

test('comments of unmanaged keys are shown and never kept', async () => {
  node.write('dev', `${node.keys.desktop} someone@example.com\n`);
  expect(accountOf(await node.plan(), 'dev').unmanaged[0]?.comment).toBe('someone@example.com');
  expect(node.leftBehind().record).not.toContain('someone');
});

test('no connection may skip the host key check, whatever way it goes', async () => {
  await node.apply(await node.plan());
  const connecting = node.calls.filter((args) => !args.includes('-G') && !args.includes('-O'));
  expect(connecting.length).toBeGreaterThan(3);
  for (const args of connecting) {
    expect(args).toContain('StrictHostKeyChecking=yes');
    expect(args).toContain('NoHostAuthenticationForLocalhost=no');
    expect(args).toContain('NoHostAuthenticationForProxyCommand=no');
  }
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
