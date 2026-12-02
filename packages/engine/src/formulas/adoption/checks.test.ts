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

/** A scripted sudo: `-n` with `/bin/sh -c :` answers `run`, `-n -l` answers `list`. */
const sudo =
  (answers: { run?: number; list?: [number, string] }): ScriptedProgram =>
  (args) => {
    if (args.includes('-l')) {
      const [code, out] = answers.list ?? [1, ''];
      return code === 0 ? ok(out) : fails(code, 'sudo: a password is required');
    }
    return (answers.run ?? 1) === 0 ? ok() : fails(1, 'sudo: a password is required');
  };

test('access.login and access.no-passwordless-sudo are named for the account', () => {
  expect(operation(accessLogin, { account: 'handspike' }).id).toBe('access.login:handspike');
  expect([accessLogin.privilege, accessLogin.version]).toEqual(['ssh-access', 1]);
  const none = operation(accessNoPasswordlessSudo, { account: 'user' });
  expect(none.id).toBe('access.no-passwordless-sudo:user');
  expect([accessNoPasswordlessSudo.privilege, accessNoPasswordlessSudo.version]).toEqual([
    'user',
    1,
  ]);
  expect(() => operation(accessLogin, { account: '1x' })).toThrow();
});

test('a login as the account whose sudo asks no password holds, and changes nothing', async () => {
  const { executor, results } = runIn(
    { id: () => ok('handspike\n'), sudo: sudo({ run: 0 }) },
    operation(accessLogin, { account: 'handspike' }),
  );
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([
    ['id', '-un'],
    ['sudo', '-k', '-n', '/bin/sh', '-c', ':'],
  ]);
});

test('a login whose sudo asks for a password fails, saying so', async () => {
  const { results } = runIn(
    { id: () => ok('handspike\n'), sudo: sudo({ run: 1 }) },
    operation(accessLogin, { account: 'handspike' }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('sudo asked handspike for a password');
});

test('a login as another account fails, naming it', async () => {
  const { results } = runIn(
    { id: () => ok('admin\n'), sudo: sudo({ run: 0 }) },
    operation(accessLogin, { account: 'handspike' }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('logged in as admin, not handspike');
});

test('a login with no sudo installed fails, as one whose sudo asks for a password', async () => {
  const { results } = runIn(
    { id: () => ok('handspike\n') },
    operation(accessLogin, { account: 'handspike' }),
  );
  expect((await results)[0]?.status).toBe('failed');
});

test('an account with no sudo rules, or only rules that ask a password, passes', async () => {
  const { executor, results } = runIn(
    { sudo: sudo({ list: [1, ''] }) },
    operation(accessNoPasswordlessSudo, { account: 'user' }),
  );
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(executor.calls).toEqual([['sudo', '-k', '-n', '-l']]);
});

test('an account on a machine with no sudo passes', async () => {
  const { results } = runIn({}, operation(accessNoPasswordlessSudo, { account: 'user' }));
  expect((await results)[0]?.status).toBe('completed');
});

test('an account with a rule that runs without a password fails, naming why', async () => {
  const listing = 'User user may run the following commands:\n    (root) NOPASSWD: /usr/bin/apt\n';
  const { results } = runIn(
    { sudo: sudo({ list: [0, listing] }) },
    operation(accessNoPasswordlessSudo, { account: 'user' }),
  );
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('user has a sudo rule that runs without a password');
  expect(result?.detail).toContain('give the Agent root');
  expect(result?.detail).toContain('NOPASSWD: /usr/bin/apt');
});
