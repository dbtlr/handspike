import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { mockProcess } from '@loomcli/testing';

import { handspike } from '../application.js';
import { loginKeys, parsePublicKey } from './keys.js';
import { attempt, plan } from './record.js';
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

const uids: Record<string, number> = { dev: 1001, ops: 1000, web: 1002 };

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
  const homes = folder('homes');
  const hub = folder('hub');
  const fleet = folder('fleet');
  const tmpdir = folder('tmp');
  for (const [name, script] of Object.entries(commands)) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  }
  for (const name of Object.keys(uids)) {
    mkdirSync(join(homes, name), { mode: 0o700 });
  }
  writeFileSync(join(hub, 'identity.json'), '{}', { mode: 0o600 });
  const hubKey = device(1);
  const laptop = device(2);
  const desktop = device(3);
  const identity = join(root, 'identity');
  writeFileSync(identity, 'a stand-in for a private key');

  const node = {
    /** The accounts Remote Login admits, or an empty text when it admits all. */
    admitted: '',
    /** Runs before each write, as another program on the Node would. */
    beforeWrite: undefined as ((account: string) => void) | undefined,
    calls: [] as string[][],
    devices: { hub: hubKey, laptop } as Record<string, string>,
    hostKey: `SHA256:${'a'.repeat(43)}`,
    keys: { desktop, hub: hubKey, laptop },
    /** Drops the connection once a write has been carried out. */
    loseAfterWrite: false,
    lost: false,
    os: 'linux',
    password: null as string | null,
    received: [] as string[],
    /** Whether the Node refuses a login although the key file allows it. */
    refuses: (_account: string, _key: string) => false,
    scripts: 0,
    ssh: {
      accounts: { dev: ['hub', 'laptop'], ops: ['hub'] } as Record<string, string[]>,
      address: 'node-b.example.com',
      connectAs: 'ops',
      default: 'dev',
    },
    sudoFor: ['dev', 'web'],
    trusted: true,
  };
  const keyFile = (account: string) => join(homes, account, '.ssh', 'authorized_keys');

  async function runScript(call: Call, account: string) {
    let script = '';
    for await (const chunk of call.stdin) {
      script += String(chunk);
    }
    node.scripts += 1;
    const writes = script.includes('mv -f') || script.includes('rm -f "$file"');
    if (writes) {
      node.beforeWrite?.(account);
    }
    const child = Bun.spawn(['/bin/sh', '-s'], {
      env: {
        HOME: join(homes, account),
        NODE_ADMITTED: node.admitted,
        NODE_SYSTEM: node.os === 'darwin' ? 'Darwin' : 'Linux',
        NODE_UID: String(uids[account]),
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
    const prompt = /-p (\S+)/u.exec(call.args.at(-1) ?? '')?.[1] ?? '';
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
    call.stderr.write(`Sorry, try again.\n${prompt}`);
    return false;
  }

  function login(args: readonly string[]) {
    const account = valueAfter(args, '-l');
    const path = keyFile(account);
    const fingerprint = parsePublicKey(hubKey)?.fingerprint ?? '';
    const allowed =
      existsSync(path) &&
      !(statSync(path).mode & 0o022) &&
      loginKeys(readFileSync(path, 'latin1')).has(hubKey) &&
      !node.refuses(account, hubKey);
    const log = [
      `debug1: Server host key: ssh-ed25519 ${node.hostKey}`,
      `debug1: Offering public key: ${identity} ED25519 ${fingerprint} explicit`,
      ...(allowed
        ? [
            `debug1: Server accepts key: ${identity} ED25519 ${fingerprint} explicit`,
            'Authenticated to node-b.example.com ([192.0.2.10]:22) using "publickey".',
          ]
        : [`${account}@node-b.example.com: Permission denied (publickey).`]),
    ];
    appendFileSync(valueAfter(args, '-E'), `${log.join('\n')}\n`);
    const mark = /login-[0-9a-f]+/u.exec(args.at(-1) ?? '')?.[0] ?? '';
    return allowed ? { stdout: `${mark}\n` } : { code: 255 };
  }

  async function ssh(call: Call) {
    const { args } = call;
    node.calls.push([...args]);
    if (args.includes('-G')) {
      return {
        stdout: `identityagent none\nidentityfile ${identity}\nidentityfile ~/.ssh/absent\n`,
      };
    }
    if (args.includes('-O')) {
      return {};
    }
    if (args.includes('-M')) {
      const text = node.trusted
        ? `debug1: Server host key: ssh-ed25519 ${node.hostKey}\ndebug1: Server accepts key: ${identity} ED25519 ${parsePublicKey(hubKey)?.fingerprint ?? ''} explicit\nAuthenticated to node-b.example.com ([192.0.2.10]:22) using "publickey".\n`
        : 'Host key verification failed.\n';
      appendFileSync(valueAfter(args, '-E'), text);
      return { code: node.trusted ? 0 : 255 };
    }
    if (node.lost) {
      return { code: 255 };
    }
    if (valueAfter(args, '-S') === 'none') {
      return login(args);
    }
    const command = args.at(-1) ?? '';
    const account = / -u (\S+)/u.exec(command)?.[1] ?? valueAfter(args, '-l');
    if (command.includes('sudo')) {
      if (!node.sudoFor.includes(account) || !(await sudoAdmits(call))) {
        return { code: 1 };
      }
    }
    call.stdout.write(`welcome\n${/ready-[0-9a-f]+/u.exec(command)?.[0] ?? ''}\n`);
    return await runScript(call, account);
  }

  async function run(args: string[], password?: string) {
    const definition = { account: 'dev', os: node.os, ssh: node.ssh, tags: [] };
    const contents = { devices: node.devices, nodes: { 'node-b': definition }, recipes: {} };
    writeFileSync(join(fleet, 'fleet.json'), JSON.stringify(contents));
    const mock = mockProcess({
      argv: [
        'access',
        ...args,
        '--state',
        hub,
        '--fleet',
        fleet,
        ...(password === undefined ? [] : ['--sudo-password-stdin']),
      ],
      home: join(root, 'operator'),
      programs: {
        ssh,
        'ssh-keygen': ({ args: given }) =>
          given.includes('-y') && given.at(-1) === identity
            ? { stdout: `${hubKey}\n` }
            : { code: 1 },
      },
      stdin: password === undefined ? '' : `${password}\nnot the password\n`,
      tmpdir,
    });
    const code = await handspike.run({ process: mock });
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
    apply: async ({ planId }: Plan, password?: string) =>
      attempt.parse(await answer(['apply', '--plan', planId ?? 'none'], password)),
    home: (account: string) => join(homes, account),
    hub,
    /** Everything the command left on this machine, to look for what must not be there. */
    leftBehind: () => ({
      record: existsSync(join(hub, 'access.json'))
        ? readFileSync(join(hub, 'access.json'), 'utf8')
        : '',
      temporary: readdirSync(tmpdir),
    }),
    mode: (account: string) => (statSync(keyFile(account)).mode & 0o777).toString(8),
    plan: async (password?: string) =>
      plan.parse(await answer(['plan', '--node', 'node-b'], password)),
    read: (account: string) =>
      existsSync(keyFile(account)) ? readFileSync(keyFile(account), 'latin1') : null,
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
