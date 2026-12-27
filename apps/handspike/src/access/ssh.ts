import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import type { Host } from '@loomcli/core';

import { AccessError } from './declaration.js';
import type { Declaration } from './declaration.js';
import { parsePublicKey } from './keys.js';
import type { Login } from './record.js';

const options = (values: Record<string, string>) =>
  Object.entries(values).flatMap(([name, value]) => ['-o', `${name}=${value}`]);

// The operator's configuration chooses the route and the keys. It cannot relax the trust in the
// host key, lend this machine's agent or ports to the Node, or replace the command that runs there.
const strict = options({
  ClearAllForwardings: 'yes',
  ForwardAgent: 'no',
  ForwardX11: 'no',
  KnownHostsCommand: 'none',
  NoHostAuthenticationForLocalhost: 'no',
  PermitLocalCommand: 'no',
  RemoteCommand: 'none',
  RequestTTY: 'no',
  StrictHostKeyChecking: 'yes',
  UpdateHostKeys: 'no',
  VerifyHostKeyDNS: 'no',
});
const alive = options({ ConnectTimeout: '10', ServerAliveCountMax: '3', ServerAliveInterval: '5' });

const sessionTimeout = 30_000;
const localTimeout = 20_000;

/** What one session on the Node came to. `refused` means that its script never started. */
export type Session =
  | { code: number; kind: 'done'; out: string }
  | { kind: 'lost' }
  | { kind: 'refused'; reason: string };

const listen = (heard: (text: string) => void) =>
  new Writable({
    write(chunk: Buffer, _, done) {
      heard(chunk.toString('latin1'));
      done();
    },
  });

/** What ssh wrote to its own log about a connection. A jump host's lines come before the Node's. */
function readLog(path: string) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const last = (pattern: RegExp) => [...text.matchAll(pattern)].at(-1)?.[1] ?? null;
  const accepted = last(/Server accepts key: .*?(SHA256:\S+)/gu);
  return {
    accepted,
    hostKey: last(/Server host key: \S+ (SHA256:\S+)/gu),
    offered: new Set(
      [...text.matchAll(/Offering public key: .*?(SHA256:\S+)/gu)].map((match) => match[1]),
    ),
    text,
    usedKey: /Authenticated to .* using "publickey"/u.test(text) ? accepted : null,
  };
}

function connectionProblem(node: string, address: string, log: string): string {
  if (/Host key verification failed|IDENTIFICATION HAS CHANGED|host key is known/u.test(log)) {
    return `SSH on this machine does not trust the host key of ${node}, so nothing was sent. Compare that key with the one on the machine itself, then add or correct it in known_hosts. To see what is trusted now, run ssh-keygen -F ${address}.`;
  }
  if (/Permission denied|Too many authentication failures/u.test(log)) {
    return `${node} refused the starting login. Check that ssh from this machine works for that account.`;
  }
  return `Cannot open an SSH connection to ${node}. Check its address and that ssh from this machine works.`;
}

type Request = {
  declared: Declaration;
  host: Pick<Host, 'env' | 'home' | 'spawn' | 'tmpdir'>;
  node: string;
  password: string | null;
};

// A security key waits for a touch, so no login with it runs unattended.
const usable = (line: string) => {
  const key = parsePublicKey(line);
  return key && !key.type.startsWith('sk-') ? key : null;
};

/**
 * The keys that ssh on this machine can use without asking anyone, each with a file that names it.
 */
async function findTestable(
  { declared, host }: Pick<Request, 'declared' | 'host'>,
  folder: string,
): Promise<Map<string, string>> {
  async function answer(program: string, args: string[], env = host.env) {
    const result = await host.spawn(program, args, {
      env,
      signal: AbortSignal.timeout(localTimeout),
      stderr: 'ignore',
    }).exited;
    return result.kind === 'exited' && result.code === 0 ? result.stdout.text.split('\n') : [];
  }
  const settings = await answer('ssh', ['-G', '-l', declared.connectAs, '--', declared.address]);
  const setting = (name: string) =>
    settings.flatMap((line) => (line.startsWith(`${name} `) ? [line.slice(name.length + 1)] : []));
  const expand = (path: string) => path.replace(/^(?:~|%d)(?=\/)/u, host.home);
  const found = new Map<string, string>();

  const [agent = 'SSH_AUTH_SOCK'] = setting('identityagent');
  if (agent !== 'none') {
    const named = agent.startsWith('$') ? host.env[agent.slice(1)] : expand(agent);
    const env = agent === 'SSH_AUTH_SOCK' ? host.env : { ...host.env, SSH_AUTH_SOCK: named };
    for (const line of await answer('ssh-add', ['-L'], env)) {
      const key = usable(line);
      if (key) {
        const path = join(folder, `key-${String(found.size)}.pub`);
        writeFileSync(path, `${key.id}\n`, { mode: 0o600 });
        found.set(key.id, path);
      }
    }
  }
  const files = setting('identityfile')
    .map(expand)
    .filter((path) => existsSync(path));
  // An empty passphrase opens only a key that has none, so this never asks for one.
  const derived = await Promise.all(
    files.map((path) => answer('ssh-keygen', ['-y', '-P', '', '-f', path])),
  );
  for (const [index, [line = '']] of derived.entries()) {
    const key = usable(line);
    const path = files[index];
    if (key && path) {
      found.set(key.id, path);
    }
  }
  return found;
}

/** Opens the one connection that every read and write of a command goes over. */
export async function connect({ declared, host, node, password }: Request) {
  const { address, connectAs } = declared;
  // A short name, because the path of the socket in it has a small limit.
  const folder = mkdtempSync(join(host.tmpdir, 'hs-'));
  const socket = join(folder, 's');
  let logs = 0;
  let passwordRefused = false;

  function nextLog() {
    logs += 1;
    return join(folder, `log-${String(logs)}`);
  }

  async function close() {
    await host.spawn('ssh', ['-S', socket, '-O', 'exit', '--', address], {
      stderr: 'ignore',
      stdout: 'ignore',
    }).exited;
    rmSync(folder, { force: true, recursive: true });
  }

  /** Runs a script as an account of the Node, through sudo unless it is the starting login. */
  async function run(account: string, script: string): Promise<Session> {
    const nonce = randomBytes(12).toString('hex');
    const ready = `ready-${nonce}\n`;
    const prompt = `password-${nonce}`;
    const shell = `/bin/sh -c 'echo ready-${nonce}; exec /bin/sh -s'`;
    const command =
      account === connectAs
        ? `exec ${shell}`
        : `cd / && exec sudo -S -k -p ${prompt} -H -u ${account} -- ${shell}`;
    let out = '';
    let errors = '';
    let started = false;
    let answered = false;
    let refusal: string | null = null;

    // Only sudo's own prompt carries the nonce, so nothing else can ask for the password.
    function hearError(text: string) {
      errors += text;
      const prompts = errors.split(prompt).length - 1;
      if (started || refusal !== null || prompts <= Number(answered)) {
        return;
      }
      if (answered) {
        passwordRefused = true;
      }
      if (passwordRefused) {
        refusal = 'sudo refused the password.';
      } else if (password === null) {
        refusal =
          'sudo needs a password. Pass --sudo-password-stdin and supply it on standard input.';
      } else {
        answered = true;
        void child.stdin?.write(`${password}\n`);
        return;
      }
      void child.stdin?.end();
    }

    async function hear(text: string) {
      out += text;
      if (!started && out.includes(ready)) {
        started = true;
        await child.stdin?.write(script);
        await child.stdin?.end();
      }
    }

    const child = host.spawn(
      'ssh',
      [
        ...strict,
        // A lost connection must end the session. Without this ssh would quietly open a new one.
        ...options({ BatchMode: 'yes', ControlMaster: 'no', ProxyCommand: 'false' }),
        '-S',
        socket,
        '-T',
        '-l',
        connectAs,
        '--',
        address,
        command,
      ],
      {
        processGroup: true,
        signal: AbortSignal.timeout(sessionTimeout),
        stderr: listen(hearError),
        stdin: 'pipe',
        stdout: listen((text) => void hear(text)),
      },
    );
    const result = await child.exited;
    const ended = result.kind === 'exited' && result.code !== 255 && !result.signal;
    if (started) {
      return ended
        ? { code: result.code, kind: 'done', out: out.slice(out.indexOf(ready) + ready.length) }
        : { kind: 'lost' };
    }
    if (refusal !== null) {
      return { kind: 'refused', reason: refusal };
    }
    if (!ended) {
      return { kind: 'lost' };
    }
    const reason =
      account === connectAs
        ? 'The starting login did not start a shell.'
        : `sudo does not let ${connectAs} act as ${account}.`;
    return { kind: 'refused', reason };
  }

  try {
    const log = nextLog();
    const opened = await host.spawn(
      'ssh',
      [
        ...strict,
        ...alive,
        ...options({ ControlPersist: '600' }),
        '-v',
        '-E',
        log,
        '-M',
        '-S',
        socket,
        '-f',
        '-N',
        '-T',
        '-l',
        connectAs,
        '--',
        address,
      ],
      { stderr: 'ignore', stdout: 'ignore' },
    ).exited;
    const { hostKey, text, usedKey } = readLog(log);
    if (opened.kind !== 'exited' || opened.code !== 0 || hostKey === null) {
      throw new AccessError(connectionProblem(node, address, text));
    }
    const testable = await findTestable({ declared, host }, folder);

    /** Tries a fresh login, over a new connection, and reports only on this key. */
    async function login(account: string, id: string): Promise<Login> {
      const identity = testable.get(id);
      const key = parsePublicKey(id);
      if (!identity || !key) {
        return 'not-tested';
      }
      const mark = `login-${randomBytes(12).toString('hex')}`;
      const path = nextLog();
      const result = await host.spawn(
        'ssh',
        [
          ...strict,
          ...alive,
          ...options({
            BatchMode: 'yes',
            ControlMaster: 'no',
            IdentitiesOnly: 'yes',
            PreferredAuthentications: 'publickey',
          }),
          '-v',
          '-E',
          path,
          '-S',
          'none',
          '-T',
          '-i',
          identity,
          '-l',
          account,
          '--',
          address,
          `/bin/sh -c 'echo ${mark}'`,
        ],
        { processGroup: true, signal: AbortSignal.timeout(localTimeout), stderr: 'ignore' },
      ).exited;
      const seen = readLog(path);
      if (result.kind !== 'exited' || result.signal || seen.hostKey !== hostKey) {
        return 'no-answer';
      }
      if (seen.usedKey === key.fingerprint && result.stdout.text.includes(`${mark}\n`)) {
        return 'works';
      }
      if (!seen.offered.has(key.fingerprint)) {
        // Another key of this machine was accepted first, so this one never had its turn.
        return seen.usedKey === null ? 'no-answer' : 'not-tested';
      }
      return seen.accepted !== null || seen.text.includes('Permission denied')
        ? 'refused'
        : 'no-answer';
    }

    return {
      close,
      hostKey,
      login,
      run,
      testable: new Set(testable.keys()),
      /** The fingerprint of the key that opened the connection, or null when none did. */
      usedKey,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type Connection = Awaited<ReturnType<typeof connect>>;
