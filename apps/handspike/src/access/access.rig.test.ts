import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { askpassEnv, down, sshArgs, up } from '@handspike/test-rig';
import type { Machine, Rig } from '@handspike/test-rig';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';

import { attempt, plan } from './record.js';
import type { Attempt, Plan } from './record.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const main = resolve(import.meta.dirname, '../main.ts');
const stranger = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH';

async function run(command: string[], input = '', env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    env: { ...process.env, ...env },
    stderr: 'pipe',
    stdin: Buffer.from(input),
    stdout: 'pipe',
    timeout: 60_000,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stderr, stdout };
}

/** An operator's machine with its own keys, SSH settings, Hub directory and fleet file. */
async function operatorOf(rig: Rig, machine: Machine, root: string) {
  const password = readFileSync(machine.passwordFile, 'utf8').trim();
  const folder = join(root, machine.kind);
  const state = join(folder, 'hub');
  const bin = join(folder, 'bin');
  for (const path of [folder, state, bin]) {
    mkdirSync(path, { mode: 0o700 });
  }
  writeFileSync(join(state, 'identity.json'), '{}', { mode: 0o600 });
  const settings = (name: string, knownHosts: string) => {
    const path = join(folder, name);
    const lines = [
      `UserKnownHostsFile "${knownHosts}"`,
      'GlobalKnownHostsFile none',
      'IdentityAgent none',
      'ControlPath none',
      `IdentityFile "${join(folder, 'hub-key')}"`,
      'Host node-b',
      `HostName ${machine.address}`,
      `HostKeyAlias ${machine.address}`,
    ];
    writeFileSync(path, `${lines.join('\n')}\n`);
    return path;
  };
  // ssh finds its settings through the account and not through HOME, so name them outright.
  writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F "$RIG_SETTINGS" "$@"\n', {
    mode: 0o700,
  });
  const trusting = settings('settings', rig.knownHostsFile);
  writeFileSync(join(folder, 'empty'), '');
  const doubting = settings('settings-doubting', join(folder, 'empty'));

  const devices: Record<string, string> = {};
  for (const name of ['hub', 'laptop']) {
    const path = join(folder, `${name}-key`);
    // eslint-disable-next-line no-await-in-loop
    await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path]);
    devices[name] = readFileSync(`${path}.pub`, 'utf8').trim();
  }

  const outputs: string[] = [];
  async function access(args: string[], given: string | null, config = trusting) {
    const result = await run(
      [
        process.execPath,
        main,
        'access',
        ...args,
        '--state',
        state,
        '--fleet',
        folder,
        ...(given === null ? [] : ['--sudo-password-stdin']),
      ],
      given === null ? '' : `${given}\n`,
      { PATH: `${bin}:${process.env.PATH ?? ''}`, RIG_SETTINGS: config },
    );
    outputs.push(result.stdout, result.stderr);
    return result;
  }

  return {
    async apply(from: Plan): Promise<Attempt> {
      const { stderr, stdout } = await access(['apply', '--plan', from.planId ?? 'none'], password);
      expect(stderr).toBe('');
      return attempt.parse(JSON.parse(stdout));
    },
    declare(accounts: Record<string, string[]>) {
      const ssh = {
        accounts,
        address: 'node-b',
        connectAs: machine.user,
        default: Object.keys(accounts)[0],
      };
      const os = machine.kind === 'macos' ? 'darwin' : 'linux';
      const nodes = { 'node-b': { account: machine.user, os, ssh, tags: [] } };
      writeFileSync(join(folder, 'fleet.json'), JSON.stringify({ devices, nodes, recipes: {} }));
    },
    devices,
    doubting: () => access(['plan', '--node', 'node-b'], password, doubting),
    leaks: () =>
      [...outputs, readFileSync(join(state, 'access.json'), 'utf8')].some((text) =>
        text.includes(password),
      ),
    /** A login with one device's own key, made without the program under test. */
    async logsIn(name: string, account: string) {
      const result = await run([
        '/usr/bin/ssh',
        '-F',
        trusting,
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        `IdentityFile="${join(folder, `${name}-key`)}"`,
        '-l',
        account,
        '-v',
        'node-b',
        'id -un',
      ]);
      const [, comment = ''] = /Server accepts key: (\S+)/u.exec(result.stderr) ?? [];
      return result.stdout.trim() === account && comment.includes(`${name}-key`);
    },
    async plan(given: string | null = password): Promise<Plan> {
      const { stderr, stdout } = await access(['plan', '--node', 'node-b'], given);
      expect(stderr).toBe('');
      return plan.parse(JSON.parse(stdout));
    },
    /** Acts as root on the Node, for what Handspike leaves to the operator. */
    async root(script: string) {
      const result = await run(
        [...sshArgs(machine, rig.knownHostsFile), `sudo -S -k -p '' /bin/sh -c '${script}'`],
        `${password}\n`,
        askpassEnv(machine),
      );
      expect([result.code, result.stderr]).toEqual([0, '']);
      return result.stdout;
    },
  };
}

const actions = (from: Plan) =>
  from.accounts.flatMap(({ steps }) =>
    steps.map(({ account, action, device }) => `${account}/${device} ${action ?? 'none'}`),
  );
const results = (from: Attempt) =>
  from.steps.map(({ account, device, login, outcome }) =>
    [`${account}/${device}`, outcome, login ?? 'null'].join(' '),
  );
const blocked = (from: Plan) =>
  from.accounts.flatMap((entry) => (entry.blocked === null ? [] : [entry.account]));

async function prove(rig: Rig, machine: Machine, root: string) {
  const { user } = machine;
  const mac = machine.kind === 'macos';
  const homes = mac ? '/Users' : '/home';
  const node = await operatorOf(rig, machine, root);
  const { hub = '' } = node.devices;
  const make = (name: string) =>
    mac
      ? `sysadminctl -addUser ${name} -password "$(uuidgen)" >/dev/null 2>&1`
      : `useradd --create-home --shell /bin/sh ${name}`;
  await node.root(['dev', 'web', 'db'].map(make).join('; '));
  // The operator prepares the starting login by hand. Another person's key is already there.
  await node.root(
    `cd ${homes}/${user} && mkdir -p .ssh && chmod 700 .ssh && printf "%s\\n" "${stranger} someone" "${hub}" > .ssh/authorized_keys && chmod 600 .ssh/authorized_keys && chown -R ${user} .ssh`,
  );

  // One account and no sudo.
  node.declare({ [user]: ['hub', 'laptop'] });
  expect(await node.logsIn('laptop', user)).toBe(false);
  const single = await node.plan(null);
  expect(actions(single)).toEqual([`${user}/hub manage`, `${user}/laptop add`]);
  expect(single.accounts[0]?.unmanaged).toHaveLength(1);
  const first = await node.apply(single);
  expect([first.outcome, results(first)]).toEqual([
    'verified',
    [`${user}/hub verified works`, `${user}/laptop verified not-tested`],
  ]);
  expect(await node.logsIn('laptop', user)).toBe(true);
  expect((await node.plan()).planId).toBeNull();

  // An administrator and a separate working account, with one account that does not exist.
  node.declare({ dev: ['hub', 'laptop'], ghost: ['hub'], [user]: ['hub'] });
  expect(blocked(await node.plan(null))).toEqual(['dev', 'ghost']);
  expect(blocked(await node.plan('not the password'))).toEqual(['dev', 'ghost']);
  const split = await node.plan();
  expect(blocked(split)).toEqual(['ghost']);
  expect(split.accounts[0]?.warnings.join(' ').includes('Remote Login')).toBe(mac);
  const second = await node.apply(split);
  if (mac) {
    // The key is in place, Remote Login refuses it, and so nothing is removed after it.
    expect([second.outcome, results(second)]).toEqual([
      'partial',
      [
        'dev/hub verified refused',
        'dev/laptop verified not-tested',
        `${user}/hub unattempted null`,
        `${user}/laptop unattempted null`,
      ],
    ]);
    for (const name of ['dev', 'web', 'db']) {
      // eslint-disable-next-line no-await-in-loop
      await node.root(`dseditgroup -o edit -a ${name} -t user com.apple.access_ssh`);
    }
    node.declare({ dev: ['hub', 'laptop'], [user]: ['hub'] });
    const admitted = await node.plan();
    expect(admitted.accounts[0]?.warnings).toEqual([]);
    expect(results(await node.apply(admitted)).at(-1)).toBe(`${user}/laptop verified null`);
  } else {
    expect([second.outcome, second.blocked.map(({ account }) => account)]).toEqual([
      'partial',
      ['ghost'],
    ]);
    expect(results(second)[0]).toBe('dev/hub verified works');
  }
  expect([await node.logsIn('laptop', 'dev'), await node.logsIn('laptop', user)]).toEqual([
    true,
    false,
  ]);
  expect(await node.root(`cat ${homes}/${user}/.ssh/authorized_keys`)).toContain(
    `${stranger} someone`,
  );

  // Several service accounts, which nobody's harness uses. The device reaches only its own.
  node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub'] });
  const services = await node.apply(await node.plan());
  expect([services.outcome, results(services)]).toEqual([
    'verified',
    [
      'db/laptop verified not-tested',
      'dev/hub unattempted null',
      'dev/laptop verified null',
      'web/hub verified works',
      `${user}/hub unattempted null`,
    ],
  ]);
  expect([await node.logsIn('laptop', 'db'), await node.logsIn('laptop', 'web')]).toEqual([
    true,
    false,
  ]);
  expect(await node.logsIn('laptop', 'dev')).toBe(false);

  // A write after which a working login breaks is undone over the connection that is still open.
  const before = await node.root(`cat ${homes}/dev/.ssh/authorized_keys`);
  const during = (account: string, then: string) =>
    node.root(
      `file=${homes}/${account}/.ssh/authorized_keys; (n=0; while [ $n -lt 600 ]; do n=$((n+1)); if grep -q handspike:laptop $file; then ${then}; break; fi; sleep 0.05; done) >/dev/null 2>&1 </dev/null &`,
    );
  await during('dev', `chmod 777 ${homes}/dev/.ssh`);
  node.declare({ db: ['laptop'], dev: ['hub', 'laptop'], [user]: ['hub'], web: ['hub'] });
  const undone = await node.apply(await node.plan());
  expect(results(undone)).toContain('dev/laptop undone null');
  expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).toBe(before);
  await node.root(`chmod 700 ${homes}/dev/.ssh`);

  // A connection that dies during a write leaves an uncertain key that can still be withdrawn.
  await during('web', `pkill -KILL -u ${user}`);
  node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub', 'laptop'] });
  const lost = await node.apply(await node.plan());
  expect(lost.outcome).toBe('uncertain');
  node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub'] });
  const recovery = await node.plan();
  expect(actions(recovery)).toContain('web/laptop remove');
  expect((await node.apply(recovery)).outcome).toBe('verified');
  expect((await node.plan()).planId).toBeNull();

  const doubted = await node.doubting();
  expect(doubted.code).not.toBe(0);
  expect(doubted.stderr).toContain('known_hosts');
  expect(node.leaks()).toBe(false);
}

describe.skipIf(!enabled)('device access on the disposable machines', () => {
  test('installs, tests, withdraws, undoes and recovers on Debian and macOS', async () => {
    // Kept when `down` fails, because it holds what an operator needs to remove the machines.
    mkdirSync(scratchRoot, { recursive: true });
    const stateDir = mkdtempSync(join(scratchRoot, 'access-rig-'));
    const root = makeScratchDirectory('access-operators');
    const rig = await up({ stateDir });
    try {
      const outcomes = await Promise.allSettled(
        rig.machines.map((machine) => prove(rig, machine, root)),
      );
      expect(outcomes).toEqual(rig.machines.map(() => ({ status: 'fulfilled', value: undefined })));
    } finally {
      await down({ stateDir });
    }
  }, 300_000);
});
