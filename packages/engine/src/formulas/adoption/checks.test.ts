import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { ScriptedProgram } from '../../executor/scripted.js';
import { operation } from '../../formula/formula.js';
import { accessLogin, accessNoPasswordlessSudo } from './checks.js';
import { fails, ok, rootedExecutor, runWith } from './fixtures.js';

function runIn(programs: Record<string, ScriptedProgram>, op: ReturnType<typeof operation>) {
  const root = makeScratchDirectory('checks');
  const executor = rootedExecutor(root, programs);
  return { executor, results: runWith(executor, [op], join(root, 'backups')) };
}

/** A scripted sudo for `-k -n -u root /bin/sh -c :`, which exits `run`. */
const sudo =
  (answers: { run: number }): ScriptedProgram =>
  () =>
    answers.run === 0 ? ok() : fails(1, 'sudo: a password is required');

test('access.login and access.no-passwordless-sudo are named for the account', () => {
  expect(operation(accessLogin, { account: 'handspike', sudo: true }).id).toBe(
    'access.login:handspike',
  );
  expect([accessLogin.privilege, accessLogin.version]).toEqual(['ssh-access', 1]);
  const none = operation(accessNoPasswordlessSudo, { account: 'user' });
  expect(none.id).toBe('access.no-passwordless-sudo:user');
  expect([accessNoPasswordlessSudo.privilege, accessNoPasswordlessSudo.version]).toEqual([
    'sudo',
    1,
  ]);
  expect(() => operation(accessLogin, { account: '1x', sudo: true })).toThrow();
});

test('a login as the account whose sudo asks no password holds, and changes nothing', async () => {
  const { executor, results } = runIn(
    { id: () => ok('handspike\n'), sudo: sudo({ run: 0 }) },
    operation(accessLogin, { account: 'handspike', sudo: true }),
  );
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([
    ['id', '-un'],
    ['sudo', '-k', '-n', '-u', 'root', '/bin/sh', '-c', ':'],
  ]);
});

test('a login checked without sudo holds as the account, and asks sudo nothing', async () => {
  const { executor, results } = runIn(
    { id: () => ok('user\n'), sudo: sudo({ run: 1 }) },
    operation(accessLogin, { account: 'user', sudo: false }),
  );
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([['id', '-un']]);
});

test('a login checked without sudo as another account fails, naming it', async () => {
  const { results } = runIn(
    { id: () => ok('admin\n') },
    operation(accessLogin, { account: 'user', sudo: false }),
  );
  expect((await results)[0]?.detail).toContain('logged in as admin, not user');
});

test('a login whose sudo asks for a password fails, saying so', async () => {
  const { results } = runIn(
    { id: () => ok('handspike\n'), sudo: sudo({ run: 1 }) },
    operation(accessLogin, { account: 'handspike', sudo: true }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('sudo asked handspike for a password');
});

test('a login as another account fails, naming it', async () => {
  const { results } = runIn(
    { id: () => ok('admin\n'), sudo: sudo({ run: 0 }) },
    operation(accessLogin, { account: 'handspike', sudo: true }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('logged in as admin, not handspike');
});

test('a login with no sudo installed fails, as one whose sudo asks for a password', async () => {
  const { results } = runIn(
    { id: () => ok('handspike\n') },
    operation(accessLogin, { account: 'handspike', sudo: true }),
  );
  expect((await results)[0]?.status).toBe('failed');
});

/** `sudo -l -U user` as root lists the user's matching Defaults, then its rules. */
const listing = (defaults: string, rules: string[]): string =>
  [
    'Matching Defaults entries for user on node-a:',
    `    ${defaults}`,
    '',
    'User user may run the following commands on node-a:',
    ...rules.map((rule) => `    ${rule}`),
    '',
  ].join('\n');

const listedAs = (answer: ReturnType<typeof ok>) =>
  runIn(
    { id: () => ok('1002\n'), sudo: () => answer },
    operation(accessNoPasswordlessSudo, { account: 'user' }),
  );

test('root lists the account’s sudo rights; rules that all ask a password pass', async () => {
  const { executor, results } = listedAs(
    ok(listing('env_reset, listpw=always', ['(ALL : ALL) ALL', '(root) /usr/bin/apt'])),
  );
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([
    ['id', '-u', 'user'],
    ['sudo', '-l', '-U', 'user'],
  ]);
});

test('an account with no sudo rights passes', async () => {
  const { results } = listedAs(ok('User user is not allowed to run sudo on node-a.\n'));
  expect((await results)[0]?.status).toBe('completed');
  const failing = listedAs(fails(1, 'User user is not allowed to run sudo on node-a.'));
  expect((await failing.results)[0]?.status).toBe('completed');
});

test('a NOPASSWD rule, even for one command and under listpw=always, fails naming it', async () => {
  const { results } = listedAs(
    ok(listing('env_reset, listpw=always', ['(ALL : ALL) ALL', '(root) NOPASSWD: /usr/bin/id'])),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('user has a sudo rule that runs without a password');
  expect(result?.detail).toContain('give the Agent root');
  expect(result?.detail).toContain('NOPASSWD: /usr/bin/id');
});

test('the no-rights words inside a rule or a Default do not pass a NOPASSWD rule', async () => {
  for (const answer of [
    listing('env_reset', ['(root) NOPASSWD: /usr/bin/printf is not allowed to run sudo']),
    listing('badpass_message="User user is not allowed to run sudo on node-a."', [
      '(root) NOPASSWD: /usr/bin/id',
    ]),
  ]) {
    const { results } = listedAs(ok(answer));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    expect((await results)[0]?.status).toBe('failed');
  }
});

test('only sudo’s whole no-rights answer passes, and exempt_group counts only among the Defaults', async () => {
  const trailing = listedAs(
    ok('User user is not allowed to run sudo on node-a. (root) NOPASSWD: /usr/bin/id\n'),
  );
  expect((await trailing.results)[0]?.status).toBe('failed');
  const argument = listedAs(ok(listing('env_reset', ['(root) /usr/bin/printf exempt_group'])));
  expect((await argument.results)[0]?.status).toBe('completed');
});

test('a Default naming exempt_group, which waives the password for its members, fails', async () => {
  const { results } = listedAs(ok(listing('env_reset, exempt_group=wheel', ['(ALL : ALL) ALL'])));
  expect((await results)[0]?.status).toBe('failed');
});

test('Defaults that skip authentication for the account fail', async () => {
  const { results } = listedAs(ok(listing('env_reset, !authenticate', ['(ALL : ALL) ALL'])));
  expect((await results)[0]?.status).toBe('failed');
});

test('a listing sudo cannot give is an unknown shape, which fails', async () => {
  const id = () => ok('1002\n');
  for (const programs of [{ id }, { id, sudo: () => fails(1, 'sudo: unknown user user') }]) {
    const { results } = runIn(programs, operation(accessNoPasswordlessSudo, { account: 'user' }));
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    const [result] = await results;
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
  }
});

test('a user ID written with leading zeros is still 0, and root', async () => {
  const { results } = runIn(
    { id: () => ok('00\n'), sudo: () => ok('User toor is not allowed to run sudo on node-a.\n') },
    operation(accessNoPasswordlessSudo, { account: 'toor' }),
  );
  expect((await results)[0]?.detail).toContain('it is root');
});

test('an account with user ID 0 is root whatever its name, and fails before sudo is asked', async () => {
  const { executor, results } = runIn(
    { id: () => ok('0\n'), sudo: () => ok('User toor is not allowed to run sudo on node-a.\n') },
    operation(accessNoPasswordlessSudo, { account: 'toor' }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('it is root');
  expect(executor.calls.map(([program]) => program)).toEqual(['id']);
});

test('a user ID id cannot give is an unknown shape, which fails before sudo is asked', async () => {
  for (const id of [
    () => fails(1, 'id: ‘user’: no such user'),
    () => ok('nobody\n'),
    () => ok('4294967295\n'),
  ]) {
    const { executor, results } = runIn(
      { id, sudo: () => ok('User user is not allowed to run sudo on node-a.\n') },
      operation(accessNoPasswordlessSudo, { account: 'user' }),
    );
    // oxlint-disable-next-line eslint/no-await-in-loop -- each case is its own machine.
    expect((await results)[0]?.status).toBe('failed');
    expect(executor.calls.map(([program]) => program)).toEqual(['id']);
  }
});
