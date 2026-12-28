import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';

import type { Child, Host, OnShutdown } from '@loomcli/core';

import { attached, lastWords, options } from './client.js';
import { AccessError } from './declaration.js';
import type { Declaration } from './declaration.js';
import { findIdentities } from './identities.js';
import { parsePublicKey } from './keys.js';
import type { Login } from './record.js';

// The operator's configuration chooses the route and the keys. It cannot relax the trust in the
// host key, lend this machine's agent or ports to the Node, or replace the command that runs there.
const strict = options({
  ClearAllForwardings: 'yes',
  FingerprintHash: 'sha256',
  ForwardAgent: 'no',
  ForwardX11: 'no',
  KnownHostsCommand: 'none',
  LogVerbose: 'none',
  NoHostAuthenticationForLocalhost: 'no',
  PermitLocalCommand: 'no',
  RemoteCommand: 'none',
  RequestTTY: 'no',
  StrictHostKeyChecking: 'yes',
  Tunnel: 'no',
  UpdateHostKeys: 'no',
  VerifyHostKeyDNS: 'no',
});
// Lets a connection through a ProxyCommand skip the host key check. Only some builds of ssh know it,
// and any other refuses to start when it is given. IgnoreUnknown would replace the operator's own.
const exemption = 'NoHostAuthenticationForProxyCommand';
const unexempted = options({ [exemption]: 'no' });

/** The settings that every connection gets, for an ssh on this machine that knows all we use. */
export async function strictFor(host: Pick<Host, 'spawn'>): Promise<string[]> {
  // Reads no settings file and opens no connection. ssh stops at the first option it does not know,
  // so the one it may lack comes last.
  const asked = await host.spawn(
    'ssh',
    ['-F', 'none', '-G', ...strict, ...attached, ...unexempted, '--', 'localhost'],
    { signal: AbortSignal.timeout(20_000) },
  ).exited;
  if (asked.kind === 'exited' && asked.code === 0) {
    return [...strict, ...unexempted];
  }
  const said = asked.kind === 'exited' ? asked.stderr.text : '';
  if (new RegExp(`Bad configuration option: ${exemption}`, 'iu').test(said)) {
    return strict;
  }
  throw new AccessError(
    'Cannot check which settings ssh on this machine knows. It must be OpenSSH 8.7 or later.',
  );
}

const alive = options({ ConnectTimeout: '10', ServerAliveCountMax: '3', ServerAliveInterval: '5' });

const sessionTimeout = 30_000;
const loginTimeout = 20_000;
// A recent sshd drops every connection from an address for a while after several failed logins.
// That says nothing about a key, so a test outlasts it.
const dropWait = 5000;
const dropRetries = 6;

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

const keyFileOf = (log: string) => `${log}-key`;

/**
 * Logs a connection to a file, and has ssh name the host key that it checks in another one beside it.
 * The Node can put lines of its own in the log, also ones that look like ssh's. The command prints
 * nothing, because ssh trusts every key that it prints. It fails for any key but the `only` one, and
 * ssh then ends the connection before it logs in, and before it says whether known_hosts trusts that
 * key. ssh takes the first value of an option, so this comes before the settings that every
 * connection gets.
 */
function logTo(path: string, only: string | null = null) {
  // The two characters that ssh reads an escape for in double quotes, and the one that starts a token.
  const keyFile = keyFileOf(path)
    .replaceAll(/["\\]/gu, String.raw`\$&`)
    .replaceAll('%', '%%');
  // A shell can inherit a function that replaces echo. ssh also asks before it has a key, and then
  // names it NONE. Without an `only` key, each key is compared with itself.
  const script = 'command echo "$1" >> "$0" && case "$1" in NONE|"$2") ;; *) exit 1 ;; esac';
  const command = `/bin/sh -c '${script}' "${keyFile}" %f ${only ?? '%f'}`;
  return [...options({ KnownHostsCommand: command }), '-v', '-E', path];
}

/** The fingerprint of the one host key that ssh checked, which for a certificate is its key's. */
function checkedHostKey(log: string): string | null {
  const path = keyFileOf(log);
  const named = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
  // ssh also asks before it has a key, and then names none.
  const [hostKey = null, ...others] = new Set(named.filter((name) => name.startsWith('SHA256:')));
  return others.length ? null : hostKey;
}

/** What ssh wrote about the Node. A jump host's own connection logs elsewhere. */
function readLog(path: string) {
  const text = existsSync(path) ? readFileSync(path, 'utf8') : '';
  // A certificate is logged with the fingerprint of its key, and only its type tells them apart.
  const keys = (pattern: RegExp) =>
    [...text.matchAll(pattern)].map(([, type = '', fingerprint = '']) =>
      type.endsWith('-CERT') ? 'certificate' : fingerprint,
    );
  const accepted = keys(/^debug1: Server accepts key: .*?(\S+) (SHA256:\S+)/gmu).at(-1) ?? null;
  return {
    accepted,
    hostKey: checkedHostKey(path),
    hostKeyAlgorithm: /^debug1: kex: host key algorithm: (\S+)/mu.exec(text)?.[1] ?? null,
    offered: new Set(keys(/^debug1: Offering public key: .*?(\S+) (SHA256:\S+)/gmu)),
    text,
    usedKey: /^Authenticated to .* using "publickey"/mu.test(text) ? accepted : null,
  };
}

const refusedHostKey = (log: string) => /^Host key verification failed/mu.test(log);

/** What to do about a host key that known_hosts does not trust, or null when that is not why. */
export function trustProblem(node: string, address: string, log: string): string | null {
  return /^(?:Host key verification failed|@.*IDENTIFICATION HAS CHANGED|No .*host key is known)/mu.test(
    log,
  )
    ? `SSH on this machine does not trust the host key of ${node}, so nothing was sent. Compare that key with the one on the machine itself, then add or correct it in known_hosts. To see what is trusted now, run ssh-keygen -F ${address}.`
    : null;
}

/** The log without the text in it that ssh did not write itself and that could hold a secret. */
const withoutSecrets = (log: string) =>
  log
    // The Node words its own disconnect, on as many lines as it likes. Nothing of ssh's own that
    // matters follows it.
    .replace(
      /^(Received disconnect from \S+ port \d+:\d+)(: Too many authentication failures)?[^]*/mu,
      '$1$2',
    )
    // A command from a settings file, and the data of a key.
    .replaceAll(
      /^(?:(?:Unable to|Couldn't) execute |command ').*$|^.*(?:AAAA|b3Blbn)[\w+/]{16}.*$/gmu,
      '',
    );

function connectionProblem(node: string, address: string, log: string): string {
  const reason = lastWords(withoutSecrets(log));
  const untrusted = trustProblem(node, address, log);
  if (untrusted !== null) {
    return `${untrusted}${reason}`;
  }
  if (/Permission denied|Too many authentication failures/u.test(log)) {
    return `${node} refused the starting login. Check that ssh from this machine works for that account.${reason}`;
  }
  return `Cannot open an SSH connection to ${node}. Check its address and that ssh from this machine works.${reason}`;
}

type Request = {
  /** The accounts whose logins may be tested. */
  accounts: readonly string[];
  declared: Declaration;
  /** The host key a plan was made with, or null to accept any that known_hosts trusts. */
  expected: string | null;
  host: Pick<Host, 'env' | 'home' | 'spawn' | 'tmpdir' | 'uid' | 'wait'>;
  node: string;
  onShutdown: OnShutdown;
  password: string | null;
};

// Ends the connection as `close` does, for a shell that goes on after the command has ended. That
// shell can inherit a function that replaces ssh or rm.
const closeAndRemove = 'command ssh -F none -S "$1" -O exit -- "$2"; command rm -rf "$0"';

/** The Node now presents another host key than the one the plan was made with. */
export class HostKeyChangedError extends Error {
  override name = 'HostKeyChangedError';
}

/** Opens the one connection that every read and write of a command goes over. */
export async function connect({
  accounts,
  declared,
  expected,
  host,
  node,
  onShutdown,
  password,
}: Request) {
  const { address, connectAs } = declared;
  const trust = await strictFor(host);
  // A short name, because the path of the socket in it has a small limit.
  const folder = mkdtempSync(join(host.tmpdir, 'hs-'));
  const socket = join(folder, 's');
  let logs = 0;
  let opening: Child | undefined;
  let passwordRefused = false;

  // A command that is ended at once cannot wait for `close`. ssh listens on its socket before it
  // goes to the background, so either this signal still ends it or the socket reaches it. SIGTERM
  // also lets an ssh that asks for a password turn the terminal's echo on again. The folder that the
  // command was started in can be gone, and then no program starts there.
  const removeHandler = onShutdown(() => {
    opening?.kill('SIGTERM');
    host.spawn('/bin/sh', ['-c', closeAndRemove, folder, socket, address], {
      cwd: '/',
      detached: true,
    });
  });

  function nextLog() {
    logs += 1;
    return join(folder, `log-${String(logs)}`);
  }

  async function close() {
    // Without the operator's settings, because some of them make ssh refuse to pass this on. In a
    // process group of its own, so that Ctrl-C cannot stop it and leave the connection open.
    await host.spawn('ssh', ['-F', 'none', '-S', socket, '-O', 'exit', '--', address], {
      processGroup: true,
      stderr: 'ignore',
      stdout: 'ignore',
    }).exited;
    // First, because ssh may still be removing it, and a file that vanishes ends the walk of the
    // folder early without an error.
    rmSync(socket, { force: true });
    rmSync(folder, { force: true, recursive: true });
    removeHandler();
  }

  /** Runs a script as an account of the Node, through sudo unless it is the starting login. */
  async function run(account: string, script: string): Promise<Session> {
    const nonce = randomBytes(12).toString('hex');
    const ready = `ready-${nonce}\n`;
    // sudo prints one percent sign for the two in its argument. A shell that echoes the command line
    // prints both, so it can never pass for the prompt.
    const prompt = `password%${nonce}`;
    const shell = `/bin/sh -c 'echo ready-${nonce}; exec /bin/sh -s'`;
    const command =
      account === connectAs
        ? `exec ${shell}`
        : `cd / && exec env LC_ALL=C sudo -S -k -p password%%${nonce} -H -u ${account} -- ${shell}`;
    let out = '';
    let errors = '';
    let started = false;
    let answered = false;
    let refusal: string | null = null;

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
        ...trust,
        ...attached,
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
    // A sudo that allows one try ends without asking again.
    if (answered && /incorrect password attempt/u.test(errors)) {
      passwordRefused = true;
      refusal = 'sudo refused the password.';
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

  /**
   * Reads the host key that the Node presents, over a connection that offers no password or key. The
   * Node need not have proved that it holds this host key.
   */
  async function readHostKey() {
    const path = nextLog();
    await host.spawn(
      'ssh',
      [
        ...logTo(path),
        ...trust,
        ...attached,
        ...alive,
        ...options({ BatchMode: 'yes', ControlMaster: 'no', PreferredAuthentications: 'none' }),
        '-S',
        'none',
        '-T',
        '-l',
        connectAs,
        '--',
        address,
        'true',
      ],
      {
        processGroup: true,
        signal: AbortSignal.timeout(loginTimeout),
        stderr: 'ignore',
        stdout: 'ignore',
      },
    ).exited;
    return readLog(path);
  }

  try {
    if (expected !== null) {
      const { hostKey, text } = await readHostKey();
      if (hostKey === null || refusedHostKey(text)) {
        throw new AccessError(connectionProblem(node, address, text));
      }
      if (hostKey !== expected) {
        throw new HostKeyChangedError();
      }
    }
    const log = nextLog();
    // Detached on purpose once it has logged in, and it runs nothing. ssh refuses -N beside the
    // SessionType that the other connections set.
    opening = host.spawn(
      'ssh',
      [
        ...logTo(log, expected),
        ...trust,
        ...alive,
        ...options({ ControlPersist: '600' }),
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
    );
    const opened = await opening.exited;
    const { hostKey, hostKeyAlgorithm, text, usedKey } = readLog(log);
    if (opened.kind !== 'exited' || opened.code !== 0 || hostKey === null) {
      // An ssh that was stopped gave no reason. Its last line can be what the Node asked for.
      const stopped = opened.kind === 'exited' && opened.signal;
      if (!stopped && expected !== null && hostKey !== null && hostKey !== expected) {
        // The Node presented the planned key first and this one now. Only another connection tells
        // whether known_hosts trusts what it presents.
        const { text: verdict } = await readHostKey();
        throw refusedHostKey(verdict)
          ? new AccessError(connectionProblem(node, address, verdict))
          : new HostKeyChangedError();
      }
      throw new AccessError(connectionProblem(node, address, stopped ? '' : text));
    }
    const identities = await findIdentities(host, folder, {
      accounts: [connectAs, ...accounts],
      address,
      hostKeyAlgorithm,
    });

    async function tryLogin(account: string, id: string): Promise<Login | 'dropped'> {
      const identity = identities.keys.get(id);
      const settings = identities.settings.get(account);
      const key = parsePublicKey(id);
      if (!identity || !settings || !key) {
        return 'not-tested';
      }
      const mark = `login-${randomBytes(12).toString('hex')}`;
      const path = nextLog();
      const result = await host.spawn(
        'ssh',
        [
          ...logTo(path),
          ...trust,
          ...attached,
          ...alive,
          ...options({
            BatchMode: 'yes',
            ControlMaster: 'no',
            IdentitiesOnly: 'yes',
            PreferredAuthentications: 'publickey',
            // The account's own settings may name another agent, which could not sign for this key.
            ...(identity.agent === null
              ? {}
              : { IdentityAgent: `"${identity.agent.replaceAll('%', '%%')}"` }),
          }),
          '-F',
          settings,
          '-S',
          'none',
          '-T',
          '-i',
          identity.file,
          '-l',
          account,
          '--',
          address,
          `/bin/sh -c 'echo ${mark}'`,
        ],
        { processGroup: true, signal: AbortSignal.timeout(loginTimeout), stderr: 'ignore' },
      ).exited;
      const seen = readLog(path);
      if (result.kind === 'exited' && !result.signal && seen.hostKey === null) {
        return 'dropped';
      }
      if (result.kind !== 'exited' || result.signal || seen.hostKey !== hostKey) {
        return 'no-answer';
      }
      if (seen.usedKey === key.fingerprint) {
        // The key was accepted. Without the mark the account ran something else, or nothing.
        return result.stdout.text.includes(`${mark}\n`) ? 'works' : 'no-answer';
      }
      const decided = seen.accepted !== null || seen.text.includes('Permission denied');
      return decided && seen.offered.has(key.fingerprint) ? 'refused' : 'no-answer';
    }

    /** Tries a fresh login, over a new connection, and reports only on this key. */
    async function login(account: string, id: string): Promise<Login> {
      let result = await tryLogin(account, id);
      for (let left = dropRetries; left > 0 && result === 'dropped'; left -= 1) {
        // eslint-disable-next-line no-await-in-loop
        await host.wait?.(dropWait);
        // eslint-disable-next-line no-await-in-loop
        result = await tryLogin(account, id);
      }
      return result === 'dropped' ? 'no-answer' : result;
    }

    return {
      close,
      hostKey,
      login,
      run,
      testable: new Set(identities.keys.keys()),
      /** The fingerprint of the key that opened the connection, or null when none did. */
      usedKey,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
export type Connection = Awaited<ReturnType<typeof connect>>;
