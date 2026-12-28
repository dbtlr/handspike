import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { beforeEach, expect, test } from 'vite-plus/test';

import type { Attempt, Plan } from './record.js';
import { makeNode } from './testing.js';

const other = `SHA256:${'b'.repeat(43)}`;
const third = `SHA256:${'c'.repeat(43)}`;

let node: ReturnType<typeof makeNode>;
beforeEach(() => {
  node = makeNode();
  node.write('ops', `${node.keys.hub} mine\n`);
  node.ssh.accounts = { dev: ['laptop'], web: ['laptop'] };
});

const stop = async (record?: 'keep' | 'reset', password?: string): Promise<string> => {
  const { code, stderr, stdout } = await node.run(
    ['plan', '--node', 'node-b', ...(record === undefined ? [] : ['--record', record])],
    password,
  );
  expect([code, stdout]).toEqual([1, '']);
  return stderr;
};
const install = async () => await node.apply(await node.plan());
const actions = (plan: Plan) =>
  Object.fromEntries(
    plan.accounts.map(({ account, steps }) => [account, steps.map(({ action }) => action)]),
  );
const accountOf = (from: Plan, name: string) =>
  from.accounts.find(({ account }) => account === name)!;
const outcome = ({ outcome: result, reason }: Attempt) => [result, reason];
const withdraw = () => {
  node.ssh.accounts = { dev: [], web: [] };
};
const recreate = (account: string, uid = 2001) => {
  node.uids = { ...node.uids, [account]: uid };
};

test('another trusted machine stops the plan, and after a reset nobody loses a key there', async () => {
  await install();
  withdraw();
  const before = node.hostKey;
  node.hostKey = other;
  const said = await stop();
  expect(said).toContain(before);
  expect(said).toContain(other);
  expect(said).toContain('--record keep');
  expect(said).toContain('--record reset');
  const plan = await node.plan(undefined, 'reset');
  expect([plan.planId, actions(plan)]).toEqual([null, { dev: [], web: [] }]);
  expect(accountOf(plan, 'dev').unmanaged).toHaveLength(1);
  expect(node.read('dev')).toContain(node.keys.laptop);
  expect((await node.plan()).planId).toBeNull();
});

test.each([
  [
    'its version',
    (line: string) => [`debug1: Remote protocol version 2.0, remote software version x ${line}`],
  ],
  [
    'a message on a line of its own',
    (line: string) => ['debug1: Remote: hello', `debug1: ${line}`],
  ],
])(
  'another trusted machine that names the old host key in %s still stops the plan',
  async (_, say) => {
    await install();
    withdraw();
    node.says = say(`Server host key: ssh-ed25519 ${node.hostKey}`);
    node.hostKey = other;
    expect(await stop()).toContain(other);
  },
);

test('a machine that starts to present a certificate for its host key stays the same one', async () => {
  await install();
  withdraw();
  node.hostCertificate = true;
  const plan = await node.plan();
  expect(actions(plan)).toEqual({ dev: ['remove'], web: ['remove'] });
  expect((await node.apply(plan)).outcome).toBe('verified');
});

test('a stopped plan leaves the keys on record and the Node alone, and asks again', async () => {
  await install();
  withdraw();
  const file = node.read('dev');
  const before = node.hostKey;
  node.hostKey = other;
  await stop();
  await stop();
  expect(node.read('dev')).toBe(file);
  node.hostKey = before;
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: ['remove'] });
});

test('an account created again under its old name is reset without the others', async () => {
  await install();
  withdraw();
  recreate('dev');
  const said = await stop();
  expect(said).toContain('user ID of dev: 1001 on record, 2001 found');
  expect(said).not.toContain('web');
  const plan = await node.plan(undefined, 'reset');
  expect(actions(plan)).toEqual({ dev: [], web: ['remove'] });
  expect((await node.apply(plan)).outcome).toBe('verified');
  expect([node.read('dev'), node.read('web')]).toEqual([expect.stringContaining('ssh-'), '']);
});

test('an approved key that is already there is taken over after a reset', async () => {
  await install();
  recreate('dev');
  await stop();
  const plan = await node.plan(undefined, 'reset');
  expect(actions(plan)).toEqual({ dev: ['manage'], web: [null] });
  expect((await node.apply(plan)).outcome).toBe('verified');
  withdraw();
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: ['remove'] });
});

test('after a renewed host key and keep, a withdrawn device is still offered for removal', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  await stop();
  const plan = await node.plan(undefined, 'keep');
  expect(actions(plan)).toEqual({ dev: ['remove'], web: ['remove'] });
  expect((await node.apply(plan)).outcome).toBe('verified');
  expect(node.read('dev')).toBe('');
});

test('an answer counts only for the differences that were just reported', async () => {
  await install();
  node.hostKey = other;
  expect(await stop('keep')).toContain('Your answer was not used');
  recreate('dev');
  expect(await stop('keep')).toContain('user ID of dev');
  // Fewer, and then another value.
  node.uids = {};
  expect(await stop('reset')).not.toContain('user ID of dev');
  node.hostKey = third;
  expect(await stop('reset')).toContain(third);
  await node.plan(undefined, 'keep');
  // The answer was used once.
  node.hostKey = other;
  expect(await stop('keep')).toContain(`${third} on record, ${other} found`);
});

test('a plan without a difference refuses an answer and ends the question', async () => {
  await install();
  const before = node.hostKey;
  expect(await stop('keep')).toContain('Nothing that could be read on node-b differs');
  node.hostKey = other;
  await stop();
  node.hostKey = before;
  expect(await stop('reset')).toContain('Nothing that could be read on node-b differs');
  node.hostKey = other;
  expect(await stop('reset')).toContain('Your answer was not used');
});

test.each([
  ['a plan', async () => await node.plan()],
  ['the apply of an earlier plan', async (plan: Plan) => await node.apply(plan)],
])('%s that finds no difference ends the question', async (_, end) => {
  await install();
  node.ssh.accounts = { dev: [], web: ['laptop'] };
  const plan = await node.plan();
  recreate('web');
  await stop();
  node.uids = {};
  await end(plan);
  recreate('web');
  expect(await stop('reset')).toContain('Your answer was not used');
});

test('a refused answer leaves an earlier plan usable', async () => {
  await install();
  withdraw();
  const plan = await node.plan();
  await stop('keep');
  expect((await node.apply(plan)).outcome).toBe('verified');
});

test('an apply of an earlier plan is stale while a difference has no answer', async () => {
  await install();
  withdraw();
  const plan = await node.plan();
  recreate('dev');
  await stop();
  expect(outcome(await node.apply(plan))).toEqual([
    'stale',
    expect.stringContaining('not the one on record'),
  ]);
  expect(node.read('dev')).toContain(node.keys.laptop);
  // The question is still open.
  expect(actions(await node.plan(undefined, 'reset'))).toEqual({ dev: [], web: ['remove'] });
});

const withoutOwner = () => {
  node.rewrite(({ held, last, pending }) => ({ held, last, pending }));
};

test('a record from before owners were saved loads and asks once', async () => {
  await install();
  withdraw();
  const plan = await node.plan();
  withoutOwner();
  expect(outcome(await node.apply(plan))[0]).toBe('stale');
  const said = await stop();
  expect(said).toContain(`host key: none on record, ${node.hostKey} found`);
  expect(said).toContain('home directory of web: none on record');
  await node.plan(undefined, 'keep');
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: ['remove'] });
});

test('an account dropped from the declaration is shown once more, and does not make the plan stale', async () => {
  await install();
  node.ssh.accounts = { constructor: ['laptop'], web: ['laptop'] };
  node.ssh.default = 'web';
  recreate('dev');
  await stop();
  const plan = await node.plan(undefined, 'reset');
  expect(actions(plan)).toEqual({ constructor: ['add'], dev: [], web: [null] });
  expect(accountOf(plan, 'dev').unmanaged).toHaveLength(1);
  // Nothing about an account that was only shown matters to the apply.
  node.write('dev', '');
  const attempt = await node.apply(plan);
  expect([attempt.outcome, attempt.blocked]).toEqual(['verified', []]);
  expect(actions(await node.plan())).toEqual({ constructor: [null], web: [null] });
});

test.each([
  ['still listed', { constructor: ['laptop'], dev: ['laptop'], web: [] }, 'partial'],
  ['no longer listed', { constructor: ['laptop'], web: [] }, 'verified'],
])(
  'a blocked account that is %s gets a warning when a reset clears its keys',
  async (_, accounts, expected) => {
    await install();
    node.ssh.accounts = accounts;
    node.ssh.default = 'web';
    node.hostKey = other;
    node.sudoFor = ['constructor', 'web'];
    await stop();
    const plan = await node.plan(undefined, 'reset');
    expect(accountOf(plan, 'dev').blocked).toContain('sudo');
    expect(accountOf(plan, 'dev').warnings).toEqual([expect.stringMatching(/laptop/u)]);
    expect(accountOf(plan, 'web').warnings).toEqual([]);
    expect((await node.apply(plan)).outcome).toBe(expected);
    expect((await node.plan()).accounts.flatMap(({ warnings }) => warnings)).toEqual([]);
  },
);

test('a blocked account keeps its keys and its owner through keep, and is compared once readable', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  node.sudoFor = ['web'];
  await stop();
  const plan = await node.plan(undefined, 'keep');
  expect(accountOf(plan, 'dev')).toMatchObject({ steps: [], warnings: [] });
  node.sudoFor = ['dev', 'web'];
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: ['remove'] });
  recreate('dev');
  expect(await stop()).toContain('user ID of dev: 1001 on record, 2001 found');
});

test('a reset of one account leaves the keys of a blocked one on record', async () => {
  await install();
  withdraw();
  node.sudoFor = ['web'];
  recreate('web');
  await stop();
  expect(accountOf(await node.plan(undefined, 'reset'), 'dev').warnings).toEqual([]);
  node.sudoFor = ['dev', 'web'];
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: [] });
});

test('leaving out the sudo password does not pass for an answer', async () => {
  node.password = 'secret';
  await node.apply(await node.plan('secret'), 'secret');
  recreate('dev');
  node.hostKey = other;
  await stop(undefined, 'secret');
  expect(await stop('reset')).not.toContain('user ID of dev');
  expect(await stop('reset', 'secret')).toContain('user ID of dev');
  expect(accountOf(await node.plan('secret', 'reset'), 'dev').steps).toHaveLength(1);
});

test('an answer without the sudo password is not told that an unread account matches', async () => {
  node.password = 'secret';
  await node.apply(await node.plan('secret'), 'secret');
  recreate('dev');
  expect(await stop(undefined, 'secret')).toContain('user ID of dev');
  expect(await stop('reset')).toMatch(/could be read on node-b differs .* blocked account/u);
  expect(await stop(undefined, 'secret')).toContain('user ID of dev');
});

test('a first apply that loses its connection saves whose keys they may be', async () => {
  const plan = await node.plan();
  node.loseAfterWrite = true;
  expect((await node.apply(plan)).outcome).toBe('uncertain');
  Object.assign(node, { loseAfterWrite: false, lost: false });
  withdraw();
  expect(actions(await node.plan())).toEqual({ dev: ['remove'], web: [] });
  recreate('dev');
  await stop();
});

test('once the last key leaves, its account and machine are not compared again', async () => {
  await install();
  node.ssh.accounts = { dev: [], web: ['laptop'] };
  await node.apply(await node.plan());
  recreate('dev');
  expect((await node.plan()).planId).toBeNull();
  withdraw();
  await node.apply(await node.plan());
  node.hostKey = other;
  node.ssh.accounts = { dev: ['laptop'], web: [] };
  expect((await install()).outcome).toBe('verified');
  node.hostKey = third;
  expect(await stop()).toContain(`${other} on record, ${third} found`);
});

test('a cancelled reset leaves the keys on record, and can be answered again', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  await stop();
  const cancelled = new AbortController();
  node.beforeClose = () => {
    cancelled.abort();
  };
  const args = ['plan', '--node', 'node-b', '--record', 'reset'];
  expect((await node.run(args, undefined, cancelled.signal)).code).toBe(130);
  node.beforeClose = undefined;
  expect(actions(await node.plan(undefined, 'keep'))).toEqual({ dev: ['remove'], web: ['remove'] });
});

test('a cancelled plan saves no question, so no later answer passes for one', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  await stop();
  // The operator has seen the host key alone. Then dev is replaced too, and the message is lost.
  recreate('dev');
  const cancelled = new AbortController();
  let atClose = '';
  node.beforeClose = () => {
    atClose = node.leftBehind().record;
    cancelled.abort();
  };
  await node.run(['plan', '--node', 'node-b'], undefined, cancelled.signal);
  node.beforeClose = undefined;
  expect(atClose).not.toContain('2001');
  expect(await stop('keep')).toContain('user ID of dev');
});

test('the message says which answer fits when only a part of the differences is new', async () => {
  await install();
  node.hostKey = other;
  recreate('dev');
  const said = await stop();
  expect(said).toMatch(/--record keep: everything listed is the same .* offered for removal/u);
  expect(said).toMatch(/--record reset: anything listed is new/u);
});

test('a failed plan with an answer leaves the question open', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  await stop();
  node.declaredOs = 'darwin';
  expect(await stop('reset')).toContain('not the os');
  node.declaredOs = undefined;
  expect(actions(await node.plan(undefined, 'keep'))).toEqual({ dev: ['remove'], web: ['remove'] });
});

test('nothing in the name of a home directory acts on the terminal', async () => {
  await install();
  const escape = String.fromCodePoint(27);
  const home = `dév${escape}[2J${String.fromCodePoint(0x20_2e)}`;
  mkdirSync(node.home(home), { mode: 0o700 });
  node.homes = { dev: home };
  const said = await stop();
  expect(said).toMatch(/home directory of dev: \S+\/dev on record, \S+\/dév\S+\[2J\S+ found/u);
  expect(said).not.toMatch(/[^\P{C}\n]/u);
});

test('forget clears a Node that does not answer, without its definition', async () => {
  node.loseAfterWrite = true;
  await install();
  const calls = node.calls.length;
  const { code, keys, stderr } = await node.forget();
  expect([code, node.calls.length]).toEqual([0, calls]);
  expect(keys).toEqual([
    {
      account: 'dev',
      device: 'laptop',
      fingerprint: expect.stringMatching(/^SHA256:/u),
      state: 'possible',
    },
  ]);
  expect(stderr).toContain('Nothing changed on the machine');
  expect(stderr).toContain('still work');
  expect(node.leftBehind().record).toBe('{}');
  const again = await node.forget();
  expect(again.code).toBe(1);
  expect(again.stderr).toContain('Nothing is on record for node-b');
});

test('after forget, the next plan is a first one', async () => {
  await install();
  withdraw();
  node.hostKey = other;
  await stop();
  expect((await node.forget()).keys.map(({ account, state }) => [account, state])).toEqual([
    ['dev', 'managed'],
    ['web', 'managed'],
  ]);
  const plan = await node.plan();
  expect([actions(plan), plan.last]).toEqual([{ dev: [], web: [] }, null]);
});

test('forget clears a plan alone, and says nothing about keys', async () => {
  const plan = await node.plan();
  const { keys, stderr } = await node.forget();
  expect(keys).toEqual([]);
  expect(stderr).not.toContain('still work');
  await expect(node.apply(plan)).rejects.toThrow(/Make a new plan/u);
});

test('forget waits for no other access command', async () => {
  await node.plan();
  const lock = takeExclusiveLock(join(node.hub, 'access.lock'));
  const { code, stderr } = await node.forget();
  lock?.release();
  expect([code, stderr]).toEqual([1, expect.stringContaining('Another access command')]);
  expect((await node.forget()).code).toBe(0);
});

test('the apply can test the same keys as its plan, also when only a shown account names them', async () => {
  node.devices = { hub: node.keys.laptop };
  node.ssh.accounts = { dev: ['hub'], web: ['hub'] };
  node.configured = (account) => [
    node.identity,
    ...(account === 'web' ? [`${node.identity}-2`] : []),
  ];
  await install();
  node.devices = { hub: node.keys.desktop };
  node.ssh.accounts = { dev: ['hub'] };
  recreate('web');
  await stop();
  const plan = await node.plan(undefined, 'reset');
  expect(actions(plan)).toEqual({ dev: ['add', 'remove'], web: [] });
  expect((await node.apply(plan)).outcome).toBe('verified');
});
