import { chmodSync, existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import type { RunResult } from '../../executor/executor.js';
import type { ScriptedProgram } from '../../executor/scripted.js';
import { operation } from '../../formula/formula.js';
import { accessAccount } from './account.js';
import { fails, fileTools, ok, rootedExecutor, runWith } from './fixtures.js';
import type { SystemName } from './shared.js';

const group = 'com.apple.access_ssh';
const notFound = (): RunResult => fails(56, '<dscl_cmd> DS Error: -14136 (eDSRecordNotFound)');

type User = { uid: number; home: string; attributes: Record<string, string> };

/**
 * A machine with a user directory: Linux's `getent` and `useradd`, or macOS's `dscl` and
 * `dseditgroup`, with `stat` and `chown` keeping each path's owner. The account `root` always
 * exists. `access` holds the members of macOS's Remote Login group, or null when it does not exist.
 */
function machine(system: SystemName, options: { access?: string[] | null } = {}) {
  const root = makeScratchDirectory('account');
  const users = new Map<string, User>([
    ['root', { uid: 0, home: system === 'linux' ? '/root' : '/var/root', attributes: {} }],
  ]);
  const owners = new Map<string, string>();
  const acls = new Map<string, string>();
  const access = options.access === undefined ? [] : options.access;
  // Every path the formula names lies outside the scratch root, so each lands under it.
  const onDisk = (path: string): string => join(root, path);
  // The folder new homes go in, root's as on a stock machine.
  mkdirSync(onDisk(system === 'linux' ? '/home' : '/Users'), { mode: 0o755, recursive: true });
  const programs: Record<string, ScriptedProgram> = {
    ...fileTools(onDisk),
    stat: (args) => ok(`${owners.get(args.at(-1) ?? '') ?? 'root'}\n`),
    // `ls -lde` of a folder: its line, then any access control entries the test gives it.
    ls: (args) =>
      ok(
        `drwxr-xr-x  2 root  wheel  64 Jan  1 00:00 ${args.at(-1) ?? ''}\n${acls.get(args.at(-1) ?? '') ?? ''}`,
      ),
    chown: (args) => {
      owners.set(args[1] ?? '', args[0] ?? '');
      return ok();
    },
    getent: (args) => {
      const user = users.get(args[1] ?? '');
      return user === undefined
        ? fails(2)
        : ok(`${args[1]}:x:${user.uid}:${user.uid}::${user.home}:/bin/sh\n`);
    },
    useradd: (args) => {
      const name = args.at(-1) ?? '';
      const home = `/home/${name}`;
      users.set(name, { uid: 1000 + users.size, home, attributes: {} });
      mkdirSync(onDisk(home), { recursive: true, mode: 0o755 });
      chmodSync(onDisk(home), 0o755);
      owners.set(home, name);
      return ok();
    },
    dscl: (args) => {
      const [, verb, record, key, value] = args;
      const name = record?.split('/').at(-1) ?? '';
      if (verb === '-read' && record === `/Groups/${group}`) {
        return access === null ? notFound() : ok(`RecordName: ${group}\n`);
      }
      if (verb === '-read') {
        const user = users.get(name);
        return user === undefined ? notFound() : ok(`NFSHomeDirectory: ${user.home}\n`);
      }
      if (verb === '-list') {
        return ok(
          [...users].map(([n, u]) => `${n}${' '.repeat(20 - n.length)}${u.uid}`).join('\n'),
        );
      }
      if (verb === '-create' && key === undefined) {
        users.set(name, { uid: -1, home: '', attributes: {} });
        return ok();
      }
      const user = users.get(name);
      if (verb === '-create' && user !== undefined && key !== undefined) {
        user.attributes[key] = value ?? '';
        if (key === 'UniqueID') {
          user.uid = Number(value);
        }
        if (key === 'NFSHomeDirectory') {
          user.home = value ?? '';
        }
        return ok();
      }
      return fails(1, `unexpected dscl ${args.join(' ')}`);
    },
    dseditgroup: (args) => {
      const member = args[args.indexOf(args.includes('-m') ? '-m' : '-a') + 1] ?? '';
      if (args[1] === 'checkmember') {
        return access?.includes(member) === true
          ? ok(`yes ${member} is a member of ${group}\n`)
          : { code: 67, stdout: `no ${member} is NOT a member of ${group}\n`, stderr: '' };
      }
      access?.push(member);
      return ok();
    },
  };
  const scripted = rootedExecutor(root, programs, join(root, 'var/root'));
  const run = (account = 'handspike') =>
    runWith(scripted, [operation(accessAccount, { account, system })], join(root, 'backups'));
  return { access, acls, executor: scripted, onDisk, owners, root, run, users };
}

test('access.account is SSH access, named for the account', () => {
  const op = operation(accessAccount, { account: 'handspike', system: 'linux' });
  expect(op.id).toBe('access.account:handspike');
  expect([accessAccount.privilege, accessAccount.version]).toEqual(['ssh-access', 1]);
  expect(() => operation(accessAccount, { account: '-x', system: 'linux' })).toThrow();
  expect(() => operation(accessAccount, { account: 'a'.repeat(33), system: 'linux' })).toThrow();
});

describe('on Linux', () => {
  test('a missing account is made with useradd, and its home made private', async () => {
    const m = machine('linux');
    expect(await m.run()).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(m.executor.calls).toContainEqual([
      'useradd',
      '--create-home',
      '--home-dir',
      '/home/handspike',
      '--user-group',
      '--shell',
      '/bin/sh',
      'handspike',
    ]);
    expect(statSync(m.onDisk('/home/handspike')).mode & 0o777).toBe(0o700);
    expect(m.owners.get('/home/handspike')).toBe('handspike');
  });

  test('an account with a private home it owns holds, and nothing changes', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(m.onDisk('/srv/hub'), { recursive: true });
    chmodSync(m.onDisk('/srv/hub'), 0o700);
    m.owners.set('/srv/hub', 'handspike');
    expect((await m.run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
    expect(m.executor.calls.map(([program]) => program)).toEqual([
      'getent',
      'stat',
      'stat',
      'stat',
    ]);
  });

  test('an existing account’s own home is made mode 0700, and nothing else is touched', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(m.onDisk('/srv/hub'), { recursive: true });
    chmodSync(m.onDisk('/srv/hub'), 0o755);
    m.owners.set('/srv/hub', 'handspike');
    expect((await m.run())[0]?.status).toBe('completed');
    expect(statSync(m.onDisk('/srv/hub')).mode & 0o777).toBe(0o700);
    expect(m.executor.calls.map(([program]) => program)).not.toContain('useradd');
    expect(m.executor.calls.map(([program]) => program)).not.toContain('chown');
  });

  test('an existing account whose home another account owns is an unknown shape, left untouched', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/shared', attributes: {} });
    mkdirSync(m.onDisk('/srv/shared'), { recursive: true });
    chmodSync(m.onDisk('/srv/shared'), 0o755);
    m.owners.set('/srv/shared', 'user');
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(statSync(m.onDisk('/srv/shared')).mode & 0o777).toBe(0o755);
    expect(m.owners.get('/srv/shared')).toBe('user');
    expect(m.executor.calls.map(([program]) => program)).toEqual([
      'getent',
      'stat',
      'stat',
      'stat',
    ]);
  });

  test('an existing account whose home sits in a folder its group can write is an unknown shape, left untouched', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(m.onDisk('/srv/hub'), { recursive: true });
    chmodSync(m.onDisk('/srv/hub'), 0o755);
    chmodSync(m.onDisk('/srv'), 0o775);
    m.owners.set('/srv/hub', 'handspike');
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('does not know this shape');
    expect(result?.detail).toContain('/srv');
    expect(statSync(m.onDisk('/srv/hub')).mode & 0o777).toBe(0o755);

    // A parent the account owns could swap the home out from under the Hub, so it is refused too.
    const owned = machine('linux');
    owned.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(owned.onDisk('/srv/hub'), { recursive: true });
    owned.owners.set('/srv', 'handspike');
    owned.owners.set('/srv/hub', 'handspike');
    expect((await owned.run())[0]?.detail).toContain('owned by handspike');
  });

  test('a root-owned parent under a folder others can write is not enough: every folder above the home is checked', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/team/hub', attributes: {} });
    mkdirSync(m.onDisk('/srv/team/hub'), { recursive: true });
    chmodSync(m.onDisk('/srv/team'), 0o755);
    chmodSync(m.onDisk('/srv'), 0o777);
    m.owners.set('/srv/team/hub', 'handspike');
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('/srv is owned by');
  });

  test('a missing account is not made in a /home others can write', async () => {
    const m = machine('linux');
    mkdirSync(m.onDisk('/home'), { recursive: true });
    chmodSync(m.onDisk('/home'), 0o777);
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('/home is owned by');
    expect(m.users.has('handspike')).toBe(false);
  });

  test('anything already at /home/<account> of a missing account is an unknown shape, and no account is made', async () => {
    const m = machine('linux');
    mkdirSync(m.onDisk('/home/handspike'), { recursive: true });
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('/home/handspike');
    expect(m.users.has('handspike')).toBe(false);
    expect(m.executor.calls.map(([program]) => program)).toEqual(['getent', 'stat', 'stat']);
  });

  test('an existing account with no home folder gets one', async () => {
    const m = machine('linux');
    m.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(m.onDisk('/srv'), { recursive: true });
    expect((await m.run())[0]?.status).toBe('completed');
    expect(statSync(m.onDisk('/srv/hub')).isDirectory()).toBe(true);
  });

  test('a home that is a link or a file is an unknown shape, left untouched', async () => {
    const linked = machine('linux');
    linked.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(linked.onDisk('/srv/real'), { recursive: true });
    symlinkSync(linked.onDisk('/srv/real'), linked.onDisk('/srv/hub'));
    const [onLink] = await linked.run();
    expect(onLink?.status).toBe('failed');
    expect(onLink?.detail).toContain('does not know this shape');
    expect(linked.executor.calls.map(([program]) => program)).toEqual(['getent']);

    const file = machine('linux');
    file.users.set('handspike', { uid: 999, home: '/srv/hub', attributes: {} });
    mkdirSync(file.onDisk('/srv'), { recursive: true });
    writeFileSync(file.onDisk('/srv/hub'), '');
    expect((await file.run())[0]?.status).toBe('failed');
  });
});

describe('on macOS', () => {
  test('a missing account is made hidden with dscl at the lowest free ID from 401, with a private home', async () => {
    const m = machine('macos');
    m.users.set('_taken', { uid: 401, home: '/var/empty', attributes: {} });
    m.users.set('other', { uid: 403, home: '/Users/other', attributes: {} });
    mkdirSync(m.onDisk('/Users'), { recursive: true });
    expect(await m.run()).toEqual([expect.objectContaining({ status: 'completed' })]);
    expect(m.users.get('handspike')).toEqual({
      uid: 402,
      home: '/Users/handspike',
      attributes: {
        UniqueID: '402',
        PrimaryGroupID: '20',
        UserShell: '/bin/sh',
        NFSHomeDirectory: '/Users/handspike',
        IsHidden: '1',
        Password: '*',
      },
    });
    expect(statSync(m.onDisk('/Users/handspike')).mode & 0o777).toBe(0o700);
    expect(m.owners.get('/Users/handspike')).toBe('handspike');
    expect(m.access).toEqual(['handspike']);
  });

  test('an existing account that Remote Login does not admit is added to its group', async () => {
    const m = machine('macos');
    m.users.set('handspike', { uid: 450, home: '/Users/handspike', attributes: {} });
    mkdirSync(m.onDisk('/Users/handspike'), { recursive: true, mode: 0o700 });
    chmodSync(m.onDisk('/Users/handspike'), 0o700);
    m.owners.set('/Users/handspike', 'handspike');
    expect((await m.run())[0]?.status).toBe('completed');
    expect(m.access).toEqual(['handspike']);
    expect(m.executor.calls).toContainEqual([
      'dseditgroup',
      '-o',
      'edit',
      '-a',
      'handspike',
      '-t',
      'user',
      group,
    ]);
    expect(m.users.get('handspike')?.attributes).toEqual({});
  });

  test('an account Remote Login admits, with a private home, holds', async () => {
    const m = machine('macos', { access: ['handspike'] });
    m.users.set('handspike', { uid: 450, home: '/Users/handspike', attributes: {} });
    mkdirSync(m.onDisk('/Users/handspike'), { recursive: true });
    chmodSync(m.onDisk('/Users/handspike'), 0o700);
    m.owners.set('/Users/handspike', 'handspike');
    expect((await m.run())[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  });

  test('with no Remote Login group, no membership is asked for or added', async () => {
    const m = machine('macos', { access: null });
    mkdirSync(m.onDisk('/Users'), { recursive: true });
    expect((await m.run())[0]?.status).toBe('completed');
    expect(m.executor.calls.map(([program]) => program)).not.toContain('dseditgroup');
  });

  test('a folder above the home whose access control list allows anything is refused; deny entries are kept', async () => {
    const m = machine('macos');
    m.acls.set('/Users', ' 0: group:everyone deny delete\n');
    expect((await m.run())[0]?.status).toBe('completed');
    const allowed = machine('macos');
    allowed.acls.set('/Users', ' 0: user:user allow add_subdirectory,delete_child\n');
    const [result] = await allowed.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('access control list that allows');
    expect(allowed.users.has('handspike')).toBe(false);
  });

  test('a folder already at the new account’s home is an unknown shape, and no account is made', async () => {
    const m = machine('macos');
    mkdirSync(m.onDisk('/Users/handspike'), { recursive: true });
    const [result] = await m.run();
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('/Users/handspike');
    expect(m.users.has('handspike')).toBe(false);
    expect(existsSync(m.onDisk('/Users/handspike'))).toBe(true);
  });
});
