import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { askpassEnv, down, sshArgs, up } from '@handspike/test-rig';
import type { Machine, Rig } from '@handspike/test-rig';
import { makeScratchDirectory, scratchRoot } from '@handspike/testing/scratch.js';
import { describe, expect, test } from 'vite-plus/test';
import { z } from 'zod';

import { attached } from './client.js';
import { parsePublicKey } from './keys.js';
import { attempt, forgotten, plan } from './record.js';
import type { Attempt, Plan } from './record.js';
import { proveForget, proveRecord } from './record.rig.js';
import { proveSessions } from './session.rig.js';

// Starts real virtual machines, so it runs only when asked, on an idle rig: HANDSPIKE_RIG=1.
const enabled = process.env.HANDSPIKE_RIG === '1';
const main = resolve(import.meta.dirname, '../main.ts');
const stranger = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH';

async function run(command: string[], input = '', env: Record<string, string | undefined> = {}) {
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

/**
 * Runs a command again while the Node drops connections. A recent sshd refuses to talk to an address
 * for some seconds after several failed logins, and this test causes failed logins on purpose.
 */
async function patiently(attemptOnce: () => ReturnType<typeof run>) {
  const dropped = /kex_exchange_identification|Cannot open an SSH connection/u;
  let result = await attemptOnce();
  for (let left = 10; left > 0 && result.code !== 0 && dropped.test(result.stderr); left -= 1) {
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(4000);
    // eslint-disable-next-line no-await-in-loop
    result = await attemptOnce();
  }
  return result;
}

/** An operator's machine with its own keys, SSH settings, Hub directory and fleet file. */
async function operatorOf(rig: Rig, machine: Machine, root: string) {
  const password = readFileSync(machine.passwordFile, 'utf8').trim();
  const folder = join(root, machine.kind);
  const state = join(folder, 'hub');
  const bin = join(folder, 'bin');
  const keys = join(folder, 'keys of node-b');
  for (const path of [folder, state, bin, keys]) {
    mkdirSync(path, { mode: 0o700 });
  }
  writeFileSync(join(state, 'identity.json'), '{}', { mode: 0o600 });
  // ssh-agent chooses a short path for its socket and removes it when it ends.
  const agent = Bun.spawn(['ssh-agent', '-D'], { stderr: 'ignore', stdout: 'pipe' });
  const greeting = await agent.stdout.getReader().read();
  const [, socket = ''] =
    /SSH_AUTH_SOCK=([^;]+);/u.exec(new TextDecoder().decode(greeting.value)) ?? [];
  const settings = (name: string, knownHosts: string) => {
    const path = join(folder, name);
    const lines = [
      `UserKnownHostsFile "${knownHosts}"`,
      'GlobalKnownHostsFile none',
      `IdentityAgent "${socket}"`,
      'ControlPath none',
      // Settings for a tunnel, each of which would leave the work of a command undone.
      'ForkAfterAuthentication yes',
      'SessionType none',
      'StdinNull yes',
      // The tokens and the space are what an operator's own settings may hold.
      `IdentityFile "${join(folder, 'keys of %n')}/hub-key"`,
      `IdentityFile "${join(folder, 'keys of %n')}/next-key"`,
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
  for (const name of ['hub', 'laptop', 'next']) {
    const path = join(keys, `${name}-key`);
    // eslint-disable-next-line no-await-in-loop
    await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', path]);
    devices[name] = readFileSync(`${path}.pub`, 'utf8').trim();
  }

  // The agent holds the key in use, which is what makes ssh offer it before any other.
  await run(['ssh-add', '-q', join(keys, 'hub-key')], '', { SSH_AUTH_SOCK: socket });

  const os = machine.kind === 'macos' ? 'darwin' : 'linux';
  const outputs: string[] = [];
  const environment = (config: string) => ({
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ''}`,
    RIG_SETTINGS: config,
  });
  /** Finds no ssh that a command started with these settings and that outlived it. */
  async function expectNoSsh() {
    let left: string[] = [];
    // An ssh that was told to end may take a moment to do so.
    for (let tries = 20; tries > 0; tries -= 1) {
      // eslint-disable-next-line no-await-in-loop
      const { code, stdout } = await run(['ps', '-axww', '-o', 'command=']);
      expect(code).toBe(0);
      left = stdout.split('\n').filter((line) => /^\S*ssh /u.test(line) && line.includes(folder));
      if (left.length === 0) {
        break;
      }
      // eslint-disable-next-line no-await-in-loop
      await Bun.sleep(100);
    }
    expect(left).toEqual([]);
  }
  async function access(args: string[], given: string | null, config = trusting) {
    const command = [process.execPath, main, 'access', ...args, '--state', state];
    command.push('--fleet', folder, ...(given === null ? [] : ['--sudo-password-stdin']));
    const result = await patiently(() =>
      run(command, given === null ? '' : `${given}\n`, environment(config)),
    );
    outputs.push(result.stdout, result.stderr);
    await expectNoSsh();
    return result;
  }

  return {
    address: machine.address,
    async apply(from: Plan, config = trusting): Promise<Attempt> {
      const args = ['apply', '--plan', from.planId ?? 'none'];
      const { stderr, stdout } = await access(args, password, config);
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
      const nodes = { 'node-b': { account: machine.user, os, ssh, tags: [] } };
      writeFileSync(join(folder, 'fleet.json'), JSON.stringify({ devices, nodes, recipes: {} }));
    },
    devices,
    doubting: () => access(['plan', '--node', 'node-b'], password, doubting),
    environment,
    folder,
    async forget() {
      const command = [process.execPath, main, 'access', 'forget', '--node', 'node-b'];
      const { code, stderr, stdout } = await run(
        [...command, '--state', state],
        '',
        environment(trusting),
      );
      expect(code, stderr).toBe(0);
      return { forgotten: forgotten.parse(JSON.parse(stdout)), stderr };
    },
    handspike: [process.execPath, main],
    /** Applies a plan and presses Ctrl-C once its first change has begun. */
    async interrupt(from: Plan) {
      const child = Bun.spawn(
        [
          process.execPath,
          main,
          'access',
          'apply',
          '--plan',
          from.planId ?? 'none',
          '--state',
          state,
          '--fleet',
          folder,
          '--sudo-password-stdin',
        ],
        {
          env: environment(trusting),
          stderr: 'pipe',
          stdin: Buffer.from(`${password}\n`),
          stdout: 'pipe',
          timeout: 60_000,
        },
      );
      // The attempt is saved right before the first change.
      const started = () => {
        const saved = z
          .record(z.string(), z.object({ last: z.object({ planId: z.string() }).nullable() }))
          .parse(JSON.parse(readFileSync(join(state, 'access.json'), 'utf8')));
        return saved['node-b']?.last?.planId === from.planId;
      };
      while (!started() && child.exitCode === null) {
        // eslint-disable-next-line no-await-in-loop
        await Bun.sleep(20);
      }
      child.kill('SIGINT');
      await child.exited;
      await expectNoSsh();
    },
    leaks: () =>
      [...outputs, readFileSync(join(state, 'access.json'), 'utf8')].some((text) =>
        text.includes(password),
      ),
    /** A login with one device's own key, made without the program under test. */
    async logsIn(name: string, account: string) {
      const command = [
        '/usr/bin/ssh',
        '-F',
        trusting,
        ...attached,
        '-o',
        'BatchMode=yes',
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        `IdentityFile="${join(keys, `${name}-key`)}"`,
        '-o',
        'IdentityAgent=none',
        '-l',
        account,
        '-v',
        'node-b',
        'id -un',
      ];
      const result = await patiently(() => run(command));
      const [, comment = ''] = /Server accepts key: (.+?) \S+ SHA256:/u.exec(result.stderr) ?? [];
      return result.stdout.trim() === account && comment.includes(`${name}-key`);
    },
    os,
    async plan(given: string | null = password, config = trusting): Promise<Plan> {
      const { stderr, stdout } = await access(['plan', '--node', 'node-b'], given, config);
      expect(stderr).toBe('');
      return plan.parse(JSON.parse(stdout));
    },
    async planAs(record: 'keep' | 'reset'): Promise<Plan> {
      const args = ['plan', '--node', 'node-b', '--record', record];
      const { code, stderr, stdout } = await access(args, password);
      expect(code, stderr).toBe(0);
      return plan.parse(JSON.parse(stdout));
    },
    /** Acts as root on the Node, for what Handspike leaves to the operator. */
    async root(script: string) {
      const command = `sudo -S -k -p '' /bin/sh -c '${script}'`;
      const result = await patiently(() =>
        run(
          [...sshArgs(machine, rig.knownHostsFile), command],
          `${password}\n`,
          askpassEnv(machine),
        ),
      );
      // The login shell may echo its commands, so standard error can hold more than a failure.
      expect(result.code, result.stderr).toBe(0);
      return result.stdout;
    },
    settings: { doubting, trusting },
    state,
    stop: () => {
      agent.kill();
    },
    /** A plan that must fail. Ask only once when the Node is off, because it never answers. */
    async stopped(repeat = patiently) {
      const command = [process.execPath, main, 'access', 'plan', '--node', 'node-b'];
      command.push('--state', state, '--fleet', folder, '--sudo-password-stdin');
      const { code, stderr, stdout } = await repeat(() =>
        run(command, `${password}\n`, environment(trusting)),
      );
      outputs.push(stdout, stderr);
      expect([code, stdout]).toEqual([1, '']);
      return stderr;
    },
    trust(text: string) {
      const lines = text
        .split('\n')
        .filter(Boolean)
        .map((key) => `${[machine.address, ...key.split(' ').slice(0, 2)].join(' ')}\n`);
      appendFileSync(rig.knownHostsFile, lines.join(''));
    },
    /** Settings that trust only these lines of known_hosts. */
    trustingLines(name: string, lines: readonly string[]) {
      const path = join(folder, `hosts-${name}`);
      writeFileSync(path, lines.map((line) => `${line}\n`).join(''));
      return settings(`settings-${name}`, path);
    },
    /** Settings that trust only the host key of this type. */
    trustingOnly(type: string) {
      const trusted = machine.hostKeys.filter((key) => key.startsWith(`${type} `));
      return this.trustingLines(
        type,
        trusted.map((key) => `${machine.address} ${key}`),
      );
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
  const node = await operatorOf(rig, machine, root);
  try {
    await proveWith(node, machine);
  } finally {
    node.stop();
  }
}

const fingerprintOf = (key: string) => parsePublicKey(key)?.fingerprint ?? '';

/** The Node presents a certificate for its host key, and claims to have another one. */
async function proveCertificate(node: Awaited<ReturnType<typeof operatorOf>>, machine: Machine) {
  const { address, folder } = node;
  const authority = join(folder, 'authority');
  const signed = join(folder, 'signed');
  const [own = '', claimed = ''] = ['ssh-ed25519', 'ecdsa-sha2-nistp256'].map(
    (type) => machine.hostKeys.find((key) => key.startsWith(`${type} `)) ?? '',
  );
  await run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', authority]);
  writeFileSync(`${signed}.pub`, `${own}\n`);
  await run([
    'ssh-keygen',
    '-q',
    '-s',
    authority,
    '-I',
    'node',
    '-h',
    '-n',
    address,
    `${signed}.pub`,
  ]);
  const certificate = readFileSync(`${signed}-cert.pub`, 'utf8').trim();
  const reload = machine.kind === 'macos' ? 'true' : 'systemctl reload ssh';
  const settings = '/etc/ssh/sshd_config.d/001-node.conf';
  const lines = [
    'HostCertificate /etc/ssh/node-cert.pub',
    `VersionAddendum Server host key: x ${fingerprintOf(claimed)}`,
  ];
  await node.root(
    `echo "${certificate}" > /etc/ssh/node-cert.pub && printf "%s\\n" ${lines.map((line) => `"${line}"`).join(' ')} > ${settings} && chmod 644 /etc/ssh/node-cert.pub ${settings} && ${reload}`,
  );
  const signer = readFileSync(`${authority}.pub`, 'utf8').trim();
  for (const [name, line] of [
    ['authority', `@cert-authority ${address} ${signer}`],
    ['certified', `${address} ${own}`],
  ] as const) {
    const config = node.trustingLines(name, [line]);
    // eslint-disable-next-line no-await-in-loop
    const planned = await node.plan(null, config);
    expect([name, planned.hostKey]).toEqual([name, fingerprintOf(own)]);
    // eslint-disable-next-line no-await-in-loop
    const proved = results(await node.apply(planned, config));
    expect([name, ...proved]).toEqual([name, `${machine.user}/hub verified works`]);
    // eslint-disable-next-line no-await-in-loop
    await node.forget();
  }
  await node.root(`rm ${settings} /etc/ssh/node-cert.pub && ${reload}`);
}

async function proveWith(node: Awaited<ReturnType<typeof operatorOf>>, machine: Machine) {
  const { user } = machine;
  const mac = machine.kind === 'macos';
  const homes = mac ? '/Users' : '/home';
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

  // Trust in a host key that is not the one ssh prefers is enough to prove a login.
  node.declare({ [user]: ['hub'] });
  for (const type of ['ecdsa-sha2-nistp256', 'ssh-rsa']) {
    const config = node.trustingOnly(type);
    // eslint-disable-next-line no-await-in-loop
    const proved = await node.apply(await node.plan(null, config), config);
    expect([type, ...results(proved)]).toEqual([type, `${user}/hub verified works`]);
    // eslint-disable-next-line no-await-in-loop
    await node.forget();
  }

  await proveCertificate(node, machine);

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
  // Polls fast, because the change must come before the write is read back.
  const during = (account: string, then: string) =>
    node.root(
      `file=${homes}/${account}/.ssh/authorized_keys; (n=0; while [ $n -lt 3000 ]; do n=$((n+1)); if grep -q handspike:laptop $file; then ${then}; break; fi; sleep 0.01; done) >/dev/null 2>&1 </dev/null &`,
    );
  await during('dev', `chmod 777 ${homes}/dev/.ssh`);
  node.declare({ db: ['laptop'], dev: ['hub', 'laptop'], [user]: ['hub'], web: ['hub'] });
  const undone = await node.apply(await node.plan());
  expect(results(undone)).toContain('dev/laptop undone null');
  expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).toBe(before);
  await node.root(`chmod 700 ${homes}/dev/.ssh`);

  // Ctrl-C during that same change still ends with the undo.
  await during('dev', `chmod 777 ${homes}/dev/.ssh`);
  await node.interrupt(await node.plan());
  expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).toBe(before);
  await node.root(`chmod 700 ${homes}/dev/.ssh`);
  const interrupted = (await node.plan()).last;
  expect(results(interrupted!)).toContain('dev/laptop undone null');

  // The login shell echoes its commands from here on, and none of that passes for a prompt.
  await node.root(
    `cd ${homes}/${user} && for file in .bashrc .zshenv; do { echo "set -x"; cat $file 2>/dev/null || true; } > next && mv next $file && chown ${user} $file; done`,
  );
  const { next = '' } = node.devices;
  const old = node.devices.hub ?? '';
  if (!mac) {
    // The server refuses the new key and takes the old one, which ssh offers first.
    await node.root(
      `echo "${next}" > /etc/ssh/revoked && echo "RevokedKeys /etc/ssh/revoked" > /etc/ssh/sshd_config.d/revoked.conf && echo "Defaults passwd_tries=1" > /etc/sudoers.d/tries && systemctl reload ssh`,
    );
    node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub'] });
    const wrong = await node.plan('not the password');
    expect(wrong.accounts.map((entry) => entry.blocked)).toEqual([
      'sudo refused the password.',
      'sudo refused the password.',
      null,
      'sudo refused the password.',
    ]);
    node.devices.hub = next;
    delete node.devices.next;
    node.declare({ db: ['laptop'], dev: ['hub'], [user]: [], web: [] });
    // Only dev changes its key. The other two accounts lose theirs after it, so neither does.
    const refused = await node.apply(await node.plan());
    expect(results(refused).slice(0, 3)).toEqual([
      'db/laptop unattempted null',
      'dev/hub verified refused',
      'dev/hub unattempted null',
    ]);
    expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).toContain(
      old.split(' ')[1] ?? '',
    );
    await node.root('rm /etc/ssh/sshd_config.d/revoked.conf && systemctl reload ssh');
  }
  // Once the server takes the new key, the same rotation goes through, with both keys at hand.
  node.devices.hub = next;
  delete node.devices.next;
  node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub'] });
  const rotated = await node.apply(await node.plan());
  expect([rotated.outcome, results(rotated)]).toEqual(['verified', expect.any(Array)]);
  expect(await node.root(`cat ${homes}/dev/.ssh/authorized_keys`)).not.toContain(
    old.split(' ')[1] ?? '',
  );
  node.devices.hub = old;
  node.declare({ db: ['laptop'], dev: ['hub'], [user]: ['hub'], web: ['hub'] });
  expect((await node.apply(await node.plan())).outcome).toBe('verified');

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
  expect(doubted.stderr).toContain('SSH said: Host key verification failed.');

  const recreate = (name: string, uid: number) =>
    mac
      ? `sysadminctl -deleteUser ${name} >/dev/null 2>&1; sysadminctl -addUser ${name} -UID ${String(uid)} -password "$(uuidgen)" >/dev/null 2>&1; dseditgroup -o edit -a ${name} -t user com.apple.access_ssh`
      : `userdel -f -r ${name} 2>/dev/null; useradd --uid ${String(uid)} --create-home --shell /bin/sh ${name}`;
  await proveRecord(node, { homes, recreate, user });
  expect(node.leaks()).toBe(false);

  await proveSessions(node, user, machine.address);
  await proveForget(node, user);
}

describe.skipIf(!enabled)('device access on the disposable machines', () => {
  test('installs, tests, withdraws, undoes, recovers, asks about what was replaced and opens sessions on Debian and macOS', async () => {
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
