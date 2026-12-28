import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';
import { z } from 'zod';

import { handspike } from '../application.js';
import { loginKeys, parsePublicKey } from './keys.js';
import { attempt, forgotten, plan } from './record.js';
import type { Plan } from './record.js';

/** A valid public key that no private key belongs to, different for each `seed`. */
export function device(seed: number): string {
  const type = Buffer.from('ssh-ed25519');
  const fields = [type, Buffer.alloc(32, seed)].flatMap((field) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(field.length);
    return [size, field];
  });
  return `ssh-ed25519 ${Buffer.concat(fields).toString('base64')}`;
}

type Program = NonNullable<NonNullable<Parameters<typeof mockProcess>[0]>['programs']>[string];
type Call = Parameters<Program>[0];

// One account has the name of a property that every JavaScript object has.
const uids: Record<string, number> = { constructor: 1003, dev: 1001, ops: 1000, web: 1002 };
type KeyName = 'desktop' | 'hub' | 'laptop';

/** The host key algorithms that ssh knows, in the order it prefers them. */
const algorithms = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'rsa-sha2-512', 'rsa-sha2-256'];
/** An RSA key has several algorithms, and none of them has the name of its type. */
const keyTypeOf = (algorithm: string) => (algorithm.startsWith('rsa-') ? 'ssh-rsa' : algorithm);

// Stand-ins for the commands that name accounts and systems. Every other command is the real one.
const commands: Record<string, string> = {
  dscl: '[ -n "$NODE_ADMITTED" ] || [ "$2" = -list ]',
  dseditgroup: `case " $NODE_ADMITTED " in *" $4 "*) echo "yes $4 is a member" ;; *) echo "no $4 is NOT a member"; exit 67 ;; esac`,
  id: `case "$1:$2" in
  -un:) echo "$NODE_USER" ;;
  -u:) echo "$NODE_UID" ;;
  ${Object.entries(uids)
    .map(([name, uid]) => `-u:${name}) echo ${String(uid)} ;;`)
    .join('\n  ')}
  *) exit 1 ;;
esac`,
  uname: 'echo "$NODE_SYSTEM"',
};

/** Settings that an operator may keep for a tunnel, with the values that do harm. */
export const tunnels = {
  ForkAfterAuthentication: 'yes',
  SessionType: 'none',
  StdinNull: 'yes',
};

/** The value that ssh uses for an option of its command line, which is the first one given. */
const optionOf = (args: readonly string[], name: string) =>
  args.find((value) => value.startsWith(`${name}=`))?.slice(name.length + 1);

/**
 * Tells KnownHostsCommand which host key is being checked, split and filled in as ssh does it. Gives
 * what ssh logs when the command fails, which ends the connection before ssh says whether
 * known_hosts trusts the key.
 */
function tellHostKey(args: readonly string[], fingerprint: string): string[] {
  const command = optionOf(args, 'KnownHostsCommand') ?? 'none';
  if (command === 'none') {
    return [];
  }
  const words = [...command.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/gu)].map(
    ([, double, single, bare]) => double?.replaceAll(/\\(["'\\ ])/gu, '$1') ?? single ?? bare ?? '',
  );
  // First to put the algorithms in order, when no key is known yet.
  for (const [purpose, key] of [
    ['ORDER', 'NONE'],
    ['HOSTNAME', fingerprint],
  ] as const) {
    const filled = words.map((word) =>
      word.replaceAll(/%(.)/gu, (_, token) => (token === 'f' ? key : token)),
    );
    const told = Bun.spawnSync(filled);
    if (told.stdout.length > 0) {
      throw new Error('KnownHostsCommand named a key to trust.');
    }
    if (told.exitCode !== 0) {
      return [
        `KnownHostsCommand-${purpose} ${filled.join(' ')} failed, status ${String(told.exitCode)}`,
        'KnownHostsCommand failed',
      ];
    }
  }
  return [];
}

const valueAfter = (args: readonly string[], option: string) =>
  args[args.indexOf(option) + 1] ?? '';

/**
 * A stand-in for a Node behind ssh. It runs the command's real scripts with the real shell, in home
 * directories under a scratch folder, and decides logins from the key files they leave there.
 */
export function makeNode() {
  const root = makeScratchDirectory('access');
  const folder = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const bin = folder('bin');
  const shellBin = folder('shell-bin');
  const homes = folder('homes');
  const hub = folder('hub');
  const fleet = folder('fleet');
  // A name that needs care on ssh's command line.
  const tmpdir = folder('tmp "of\\a\tnode');
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  }
  writeFileSync(join(shellBin, 'ssh'), `#!/bin/sh\nprintf '%s\\0' "$@" > "$HEARD"\n`, {
    mode: 0o700,
  });
  for (const name of Object.keys(uids)) {
    mkdirSync(join(homes, name), { mode: 0o700 });
  }
  writeFileSync(join(hub, 'identity.json'), '{}', { mode: 0o600 });
  const hubKey = device(1);
  const laptop = device(2);
  const desktop = device(3);
  const identity = join(root, 'identity');
  // The private keys on the operator's machine, by the path of each file.
  const files: Record<string, string> = { [identity]: hubKey, [`${identity}-2`]: desktop };
  for (const path of Object.keys(files)) {
    writeFileSync(path, 'a stand-in for a private key');
  }

  const node = {
    /** The accounts Remote Login admits, or an empty text when it admits all. */
    admitted: '',
    /** The names of the keys that the operator's agent holds. */
    agent: [] as KeyName[],
    /** The agent that the operator's settings name for an account. */
    agentOf: undefined as ((account: string) => string) | undefined,
    /** Runs when a command closes its first connection. */
    beforeClose: undefined as (() => void) | undefined,
    /** Runs before each write, as another program on the Node would. */
    beforeWrite: undefined as ((account: string) => void) | undefined,
    /**
     * What the Node does on its next connections, one on each: show a trusted host key that it cannot
     * prove, close before it shows any for null, or show its own.
     */
    bluffs: [] as (string | null | undefined)[],
    calls: [] as string[][],
    /** Whether the Node trusts a certificate that this machine has for every key. */
    certified: false,
    /** The identity files that `ssh -G` prints for an account. */
    configured: (_account: string): string[] => [identity, '~/.ssh/absent'],
    /** The os in the fleet file, when it is not the Node's own. */
    declaredOs: undefined as string | undefined,
    /** How many programs the command started that go on after it ends. */
    detached: 0,
    devices: { hub: hubKey, laptop } as Record<string, string>,
    /** The signal that ended the command's process, if one did. */
    endedBy: (): string | undefined => undefined,
    env: {} as Record<string, string>,
    /** What ssh logs, line by line, when the first connection fails. */
    failure: undefined as { killed?: boolean; log: string[] } | undefined,
    /** The value of FingerprintHash in the operator's settings. */
    fingerprints: 'SHA256',
    /** Accounts that now have the home directory of another one. */
    homes: {} as Record<string, string>,
    /** Whether the Node presents a certificate for its host key. */
    hostCertificate: false,
    hostKey: `SHA256:${'a'.repeat(43)}`,
    /** The host key algorithms of the server that an account's settings lead to. */
    hostKeyAlgorithms: (_account: string) => algorithms,
    /** The type of the only host key of the Node that known_hosts trusts. */
    hostKeyType: 'ssh-ed25519',
    keys: { desktop, hub: hubKey, laptop },
    /** Drops the connection once a write has been carried out. */
    loseAfterWrite: false,
    lost: false,
    /** An option that ssh on this machine is too old to know. */
    missing: undefined as string | undefined,
    /** The accounts whose shell runs no commands. */
    mute: [] as string[],
    /** The sockets of the first connections that no command has closed. */
    open: new Set<string>(),
    /** How many connections were opened that log in. */
    opened: 0,
    os: 'linux',
    password: null as string | null,
    received: [] as string[],
    /** Whether the Node refuses a login although the key file allows it. */
    refuses: (_account: string, _key: string) => false,
    /** What the Node makes ssh log before ssh logs its host key. */
    says: [] as string[],
    /** The first line that each script's shell read. */
    scriptStarts: [] as string[],
    scripts: 0,
    /** Sends a signal to the running command. */
    signal: undefined as ReturnType<typeof mockProcess>['signals']['raise'] | undefined,
    /** How many of the next logins the Node drops before it says who it is. */
    silent: 0,
    ssh: {
      accounts: { dev: ['hub', 'laptop'], ops: ['hub'] } as Record<string, string[]>,
      address: 'node-b.example.com',
      connectAs: 'ops',
      default: 'dev',
    },
    sudoFor: ['constructor', 'dev', 'web'],
    /** The logins tried, each with the number of lines in the key file at that moment. */
    tested: [] as string[],
    /** Whether login shells echo the commands they run. */
    traces: false,
    /** How often sudo asks for a password before it gives up. */
    tries: 3,
    trusted: true,
    /** A setting for a tunnel that the operator keeps for every machine. */
    tunnel: undefined as keyof typeof tunnels | undefined,
    /** User IDs that differ from the usual ones. */
    uids: {} as Record<string, number>,
    /**
     * Runs while a command connects: on a connection that only reads the host key, before the main
     * one has logged in, and once that one is open and the command has not heard of it yet.
     */
    whileConnecting: undefined as ((stage: 'host-key' | 'login' | 'open') => void) | undefined,
  };
  const keyFile = (account: string) => join(homes, account, '.ssh', 'authorized_keys');

  async function runScript(call: Call, account: string) {
    let script = '';
    for await (const chunk of call.stdin) {
      script += String(chunk);
    }
    node.scripts += 1;
    node.scriptStarts.push(script.split('\n')[0] ?? '');
    const writes = script.includes('mv -f') || script.includes('rm -f "$file"');
    if (writes) {
      node.beforeWrite?.(account);
    }
    const child = Bun.spawn(['/bin/sh', '-s'], {
      env: {
        HOME: join(
          homes,
          Object.hasOwn(node.homes, account) ? (node.homes[account] ?? '') : account,
        ),
        NODE_ADMITTED: node.admitted,
        NODE_SYSTEM: node.os === 'darwin' ? 'Darwin' : 'Linux',
        NODE_UID: String({ ...uids, ...node.uids }[account]),
        NODE_USER: account,
        PATH: [bin, '/usr/bin', '/bin'].join(delimiter),
      },
      stderr: 'ignore',
      stdin: Buffer.from(script),
      stdout: 'pipe',
    });
    const stdout = await new Response(child.stdout).text();
    const code = await child.exited;
    if (writes && node.loseAfterWrite) {
      node.lost = true;
      return { code: 255 };
    }
    return { code, stdout };
  }

  async function sudoAdmits(call: Call): Promise<boolean> {
    if (node.password === null) {
      return true;
    }
    const prompt = (/-p (\S+)/u.exec(call.args.at(-1) ?? '')?.[1] ?? '').replace('%%', '%');
    call.stderr.write(prompt);
    let first = '';
    for await (const chunk of call.stdin.iterator({ destroyOnReturn: false })) {
      first = String(chunk);
      break;
    }
    if (first) {
      node.received.push(first.trimEnd());
    }
    if (first === `${node.password}\n`) {
      return true;
    }
    call.stderr.write(
      node.tries === 1 ? 'sudo: 1 incorrect password attempt\n' : `Sorry, try again.\n${prompt}`,
    );
    return false;
  }

  const print = (args: readonly string[], text: string) =>
    node.fingerprints === 'MD5' && !args.includes('FingerprintHash=sha256')
      ? text.replaceAll(/SHA256:\S+/gu, 'MD5:7d:02:76')
      : text;

  // Offers keys in the order real ssh does: first those that the agent holds, then the one named on
  // the command line, then the configured ones.
  function offersOf(args: readonly string[], account: string) {
    const settings = args.includes('-F')
      ? readFileSync(valueAfter(args, '-F'), 'utf8')
          .split('\n')
          .flatMap((line) => (line.startsWith('identityfile ') ? [line.slice(13)] : []))
      : node.configured(account);
    const given = valueAfter(args, '-i');
    const named = given.endsWith('.pub') ? readFileSync(given, 'utf8').trim() : files[given];
    const listed = [named, ...settings.map((path) => files[path])].flatMap((key) => key ?? []);
    const agent = node.agent.map((name) => node.keys[name]);
    return [...new Set([...agent.filter((key) => listed.includes(key)), ...listed])];
  }

  /** The algorithms that ssh asks for, in order. */
  function wanted(args: readonly string[]) {
    const settings =
      args.includes('-F') && valueAfter(args, '-F') !== 'none'
        ? readFileSync(valueAfter(args, '-F'), 'utf8')
        : '';
    // Only without a list of its own does ssh prefer the type that known_hosts trusts.
    const trusted = algorithms.filter((name) => keyTypeOf(name) === node.hostKeyType);
    const [, list] = /^hostkeyalgorithms (.+)/mu.exec(settings) ?? [];
    return list?.split(',') ?? [...trusted, ...algorithms];
  }

  /** What ssh logs about the host key, and whether it then trusts the Node. */
  function greet(args: readonly string[]) {
    const bluff = node.bluffs.shift();
    if (bluff === null) {
      return { log: ['Connection closed by 192.0.2.10 port 22'], trusted: false };
    }
    const offered = node.hostKeyAlgorithms(valueAfter(args, '-l'));
    const algorithm = wanted(args).find((name) => offered.includes(name));
    if (algorithm === undefined) {
      return { log: ['debug1: kex: host key algorithm: (no match)'], trusted: false };
    }
    const type = keyTypeOf(algorithm);
    const known = node.trusted && type === node.hostKeyType;
    const own = type === node.hostKeyType ? node.hostKey : `SHA256:${'z'.repeat(43)}`;
    const fingerprint = bluff ?? own;
    // ssh checks a key first, and only then the proof that the Node holds it.
    const problem = tellHostKey(args, fingerprint);
    if (!problem.length && !known && bluff === undefined) {
      problem.push('Host key verification failed.');
    }
    if (!problem.length && bluff !== undefined) {
      problem.push('ssh_dispatch_run_fatal: Connection to 192.0.2.10 port 22: incorrect signature');
    }
    const trusted = !problem.length;
    const log = [
      ...node.says,
      `debug1: kex: host key algorithm: ${algorithm}`,
      node.hostCertificate
        ? `debug1: Server host certificate: ${type}-cert-v01@openssh.com ${fingerprint}, serial 0 ID "node" CA ssh-ed25519 SHA256:${'c'.repeat(43)} valid forever`
        : `debug1: Server host key: ${type} ${fingerprint}`,
      ...(trusted ? ['debug1: SSH2_MSG_NEWKEYS sent'] : problem),
    ];
    return { log, trusted };
  }

  function login(args: readonly string[]) {
    if (node.silent > 0) {
      node.silent -= 1;
      return { code: 255 };
    }
    const account = valueAfter(args, '-l');
    const path = keyFile(account);
    const file = existsSync(path) ? readFileSync(path, 'latin1') : '';
    const trusted = file && !(statSync(path).mode & 0o022) ? loginKeys(file) : new Set();
    node.tested.push(`${account} ${String(file.split('\n').filter(Boolean).length)}`);
    const { log, trusted: known } = greet(args);
    if (!known) {
      appendFileSync(valueAfter(args, '-E'), print(args, `${log.join('\n')}\n`));
      return { code: 255 };
    }
    // Without the agent that holds it, ssh can offer a key by its public half and never sign for it.
    const given = valueAfter(args, '-i');
    const settings = args.includes('-F') ? readFileSync(valueAfter(args, '-F'), 'utf8') : '';
    const signs =
      !given.endsWith('.pub') ||
      args.some((value) => /^IdentityAgent="?\/agent"?$/u.test(value)) ||
      (!args.some((value) => value.startsWith('IdentityAgent=')) &&
        /^identityagent "?\/agent"?$/mu.test(settings));
    let accepted = false;
    for (const key of offersOf(args, account)) {
      const name = `identity ED25519 ${parsePublicKey(key)?.fingerprint ?? ''} explicit`;
      const certificate = name.replace('ED25519', 'ED25519-CERT');
      log.push(`debug1: Offering public key: ${name}`);
      if (trusted.has(key) && !node.refuses(account, key)) {
        log.push(`debug1: Server accepts key: ${name}`);
        accepted = signs;
      } else if (node.certified) {
        log.push(
          `debug1: Offering public key: ${certificate}`,
          `debug1: Server accepts key: ${certificate}`,
        );
        accepted = true;
      }
      if (accepted) {
        break;
      }
    }
    log.push(
      accepted
        ? 'Authenticated to node-b.example.com ([192.0.2.10]:22) using "publickey".'
        : `${account}@node-b.example.com: Permission denied (publickey).`,
    );
    appendFileSync(valueAfter(args, '-E'), print(args, `${log.join('\n')}\n`));
    if (!accepted) {
      return { code: 255 };
    }
    const mark = /login-[0-9a-f]+/u.exec(args.at(-1) ?? '')?.[0] ?? '';
    // The login works, and then ssh runs nothing on it or shows none of the output.
    if (tunnelled(args, 'ForkAfterAuthentication', 'SessionType')) {
      return {};
    }
    return node.mute.includes(account)
      ? { code: 1, stdout: 'This account is currently not available.\n' }
      : { stdout: `${mark}\n` };
  }

  /** Whether the operator's tunnel setting decides this run of ssh. */
  const tunnelled = (args: readonly string[], ...names: (keyof typeof tunnels)[]) =>
    names.some(
      (name) =>
        node.tunnel === name &&
        valueAfter(args, '-F') !== 'none' &&
        !args.some((value) => value.startsWith(`${name}=`)),
    );

  async function ssh(call: Call) {
    const { args } = call;
    node.calls.push([...args]);
    if (node.missing !== undefined && args.some((value) => value.startsWith(`${node.missing}=`))) {
      const option = node.missing.toLowerCase();
      return {
        code: 255,
        stderr: `command-line: line 0: Bad configuration option: ${option}\n`,
      };
    }
    // Real ssh refuses these two with that setting, because they name no command to detach.
    if (
      (args.includes('-G') || args.includes('-O')) &&
      tunnelled(args, 'ForkAfterAuthentication')
    ) {
      return { code: 255, stderr: 'Cannot fork into background without a command to execute.\n' };
    }
    if (args.includes('-G')) {
      const lines = [
        'hostname node-b.example.com',
        'port 22',
        `hostkeyalgorithms ${algorithms.join(',')}`,
        `identityagent ${node.agentOf?.(valueAfter(args, '-l')) ?? (node.agent.length ? '/agent' : 'none')}`,
        ...node.configured(valueAfter(args, '-l')).map((path) => `identityfile ${path}`),
      ];
      return { stdout: `${lines.join('\n')}\n` };
    }
    if (args.includes('-O')) {
      node.beforeClose?.();
      node.open.delete(valueAfter(args, '-S'));
      return {};
    }
    if (node.failure && args.includes('-M')) {
      appendFileSync(valueAfter(args, '-E'), `${node.failure.log.join('\r\n')}\r\n`);
      return node.failure.killed ? { signal: 'SIGINT' as const } : { code: 255 };
    }
    if (args.includes('PreferredAuthentications=none')) {
      node.whileConnecting?.('host-key');
    }
    if (args.includes('-M')) {
      node.whileConnecting?.('login');
      if (call.signal.aborted) {
        return { signal: 'SIGTERM' as const };
      }
    }
    if (args.includes('-M') || args.includes('PreferredAuthentications=none')) {
      const { log, trusted } = greet(args);
      const opens = trusted && args.includes('-M');
      if (opens) {
        node.opened += 1;
        node.open.add(valueAfter(args, '-S'));
        log.push(
          `debug1: Server accepts key: identity ED25519 ${parsePublicKey(hubKey)?.fingerprint ?? ''} explicit`,
          'Authenticated to node-b.example.com ([192.0.2.10]:22) using "publickey".',
        );
      }
      appendFileSync(valueAfter(args, '-E'), print(args, `${log.join('\n')}\n`));
      if (opens) {
        node.whileConnecting?.('open');
      }
      return { code: opens ? 0 : 255 };
    }
    if (node.lost) {
      return { code: 255 };
    }
    if (valueAfter(args, '-S') === 'none') {
      return login(args);
    }
    if (tunnelled(args, 'ForkAfterAuthentication', 'StdinNull')) {
      return {};
    }
    const command = args.at(-1) ?? '';
    const account = / -u (\S+)/u.exec(command)?.[1] ?? valueAfter(args, '-l');
    if (node.traces) {
      call.stderr.write(`+ ${command}\n`);
    }
    if (command.includes('sudo')) {
      if (!node.sudoFor.includes(account) || !(await sudoAdmits(call))) {
        return { code: 1 };
      }
    }
    call.stdout.write(`welcome\n${/ready-[0-9a-f]+/u.exec(command)?.[0] ?? ''}\n`);
    return await runScript(call, account);
  }

  /** Runs a real shell, and passes on to the stand-in what it calls ssh with. */
  async function shell(call: Call) {
    node.detached += Number(call.detached);
    const heard = join(root, `shell-${String(node.detached)}`);
    const child = Bun.spawn([call.command, ...call.args], {
      cwd: call.cwd,
      env: { HEARD: heard, PATH: [shellBin, '/usr/bin', '/bin'].join(delimiter) },
      stderr: 'ignore',
      stdin: 'ignore',
      stdout: 'ignore',
    });
    const code = await child.exited;
    if (existsSync(heard)) {
      const args = readFileSync(heard, 'utf8').split('\0').slice(0, -1);
      await ssh({ ...call, args, command: 'ssh' });
    }
    return { code };
  }

  async function run(args: string[], password?: string, signal?: AbortSignal) {
    const definition = { account: 'dev', os: node.declaredOs ?? node.os, ssh: node.ssh, tags: [] };
    const contents = { devices: node.devices, nodes: { 'node-b': definition }, recipes: {} };
    writeFileSync(join(fleet, 'fleet.json'), JSON.stringify(contents));
    return await start(
      [...args, '--fleet', fleet, ...(password === undefined ? [] : ['--sudo-password-stdin'])],
      password,
      signal,
    );
  }

  /** Runs an access command as given, whether or not there is a fleet file. */
  async function start(args: string[], password?: string, signal?: AbortSignal) {
    const mock = mockProcess({
      argv: ['access', ...args, '--state', hub],
      env: node.env,
      home: join(root, 'operator'),
      programs: {
        '/bin/sh': shell,
        hostname: () => ({ stdout: 'hub.local\n' }),
        id: () => ({ stdout: 'operator\n' }),
        // A process that a signal ended starts nothing more, and only what it detached goes on.
        ssh: async (call) =>
          mock.endedBy === undefined
            ? await ssh(call)
            : await Promise.withResolvers<never>().promise,
        'ssh-add': () => ({
          stdout: node.agent.map((name) => `${node.keys[name]} ${name}\n`).join(''),
        }),
        'ssh-keygen': ({ args: given }) => {
          const key = files[given.at(-1) ?? ''];
          return key ? { stdout: `${key}\n` } : { code: 1 };
        },
      },
      stdin: password === undefined ? '' : `${password}\nnot the password\n`,
      tmpdir,
    });
    node.endedBy = () => mock.endedBy;
    node.signal = (name) => {
      mock.signals.raise(name);
    };
    const code = await handspike.run({ process: mock, ...(signal ? { signal } : {}) });
    return { code, stderr: mock.stderr.text, stdout: mock.stdout.text };
  }

  async function answer(args: string[], password?: string): Promise<unknown> {
    const { code, stderr, stdout } = await run(args, password);
    if (code !== 0) {
      throw new Error(stderr);
    }
    return JSON.parse(stdout);
  }

  return Object.assign(node, {
    addKey(path: string, key: string) {
      files[path] = key;
      writeFileSync(path, 'a stand-in for a private key');
    },
    apply: async ({ planId }: Plan, password?: string) =>
      attempt.parse(await answer(['apply', '--plan', planId ?? 'none'], password)),
    forget: async () => {
      rmSync(join(fleet, 'fleet.json'), { force: true });
      const { code, stderr, stdout } = await start(['forget', '--node', 'node-b']);
      return { code, keys: code === 0 ? forgotten.parse(JSON.parse(stdout)).keys : [], stderr };
    },
    home: (account: string) => join(homes, account),
    hub,
    identity,
    /** Everything the command left on this machine, to look for what must not be there. */
    leftBehind: () => ({
      record: existsSync(join(hub, 'access.json'))
        ? readFileSync(join(hub, 'access.json'), 'utf8')
        : '',
      temporary: readdirSync(tmpdir),
    }),
    mode: (account: string) => (statSync(keyFile(account)).mode & 0o777).toString(8),
    plan: async (password?: string, record?: 'keep' | 'reset') =>
      plan.parse(
        await answer(
          ['plan', '--node', 'node-b', ...(record === undefined ? [] : ['--record', record])],
          password,
        ),
      ),
    read: (account: string) =>
      existsSync(keyFile(account)) ? readFileSync(keyFile(account), 'latin1') : null,
    /** Changes the saved record of the Node, as an older version could have left it. */
    rewrite(change: (saved: Record<string, unknown>) => Record<string, unknown>) {
      const path = join(hub, 'access.json');
      const saved = z
        .record(z.string(), z.record(z.string(), z.unknown()))
        .parse(JSON.parse(readFileSync(path, 'utf8')));
      saved['node-b'] = change(saved['node-b'] ?? {});
      writeFileSync(path, JSON.stringify(saved), { mode: 0o600 });
    },
    run,
    stray: (account: string) =>
      existsSync(join(homes, account, '.ssh'))
        ? readdirSync(join(homes, account, '.ssh')).filter((name) => name !== 'authorized_keys')
        : [],
    write(account: string, text: string, mode = 0o600) {
      mkdirSync(join(homes, account, '.ssh'), { mode: 0o700, recursive: true });
      writeFileSync(keyFile(account), text, 'latin1');
      chmodSync(keyFile(account), mode);
    },
  });
}
