import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import type { Channel } from '@handspike/engine/executor/remote/channel.js';
import { linesOf } from '@handspike/engine/executor/remote/lines.js';
import {
  inspectionArgs,
  inspectionTimeoutMs,
  parseInspection,
} from '@handspike/engine/inventory/probe.js';
import { maxInventoryBytes } from '@handspike/engine/inventory/schema.js';
import type { Inventory } from '@handspike/engine/inventory/schema.js';
import type { Host } from '@loomcli/core';

import { servePassword } from './askpass.js';
import type { PasswordServer } from './askpass.js';
import type {
  BuildTarget,
  SshAccount,
  SshConnectOptions,
  SshLogin,
  SshMachine,
} from './connection.js';
import {
  ElevationRefusedError,
  HostKeyRefusedError,
  InspectionFailedError,
  LoginRefusedError,
  SshConnectionError,
  SshSettingError,
  SudoRefusedError,
  UnsupportedTargetError,
} from './errors.js';
import {
  knownHostsLines,
  knownHostsName,
  normalHostKey,
  pinKeys,
  pinnedKeys,
  readKnownHosts,
  sameKeys,
} from './known-hosts.js';
import {
  checkAccountName,
  canonicalIdentity,
  controlSocket,
  exitArguments,
  firstContactKnownHosts,
  masterArguments,
  sessionArguments,
  sshPathValue,
} from './options.js';
import {
  accountLayout,
  checkScript,
  hashProgram,
  installScript,
  systemLayout,
} from './programs.js';
import type { InstallLayout } from './programs.js';
import { shellCommand } from './quote.js';
import { startSsh } from './spawn.js';
import type { SshInput, SshProcess } from './spawn.js';
import { buildTargetOf, parseTargetProbe, targetProbeScript, targetSystem } from './target.js';

// The Hub's SSH transport (ADR-0045): one OpenSSH master connection to a machine, the build checked
// and installed on it, and sessions over the master with the installed copy's `executor` command,
// each a Channel. The protocol's client turns a Channel into an Executor (connect.ts).

/** What the transport reads from the run: the environment's `PATH`, its folder, and `mkfifo`. */
export type SshHost = Pick<Host, 'cwd' | 'env' | 'spawn'>;

/** How one session starts. */
export type SessionOptions = {
  /**
   * The words of the command the session runs as its account, given the installed copy's path.
   * `<installed copy> executor` when omitted; a test states another.
   */
  command?: (installed: string) => readonly string[];
};

/** An open transport to one machine, with one login. */
export type SshTransport = {
  /** The machine's build target. */
  target: BuildTarget;
  /** The installed copy's path on the machine. */
  installed: string;
  /**
   * Whether the installed copy is root's, which the Hub may run as any account, or the login
   * account's own, which it runs only as that account (ADR-0045).
   */
  copy: 'root' | 'login';
  /**
   * Checks the installed copy's SHA-256, installs the build when it is missing or differs and
   * checks it again, then starts a session as the account and answers its Channel. Ending the
   * Channel ends the session's input.
   */
  startSession: (as: SshAccount, options?: SessionOptions) => Promise<Channel>;
  /** Ends every session's input, waits for each to end, ends the master, and removes the folder. */
  close: () => Promise<void>;
};

/** How a remote program finished. */
type Finished = { code: number; stdout: string; stderr: string };

/** How a command reaches an account: the words before it, and whether sudo reads a password line. */
type Privilege = { prefix: readonly string[]; passwordLine: boolean };

/** How long a master has to log in before the Hub gives up on it. */
const loginDeadlineMs = 120_000;

/**
 * Checks the machine and the login before anything runs, and answers the machine with its identity
 * spelled as OpenSSH spells it, and its declared keys.
 */
function checkSettings(
  given: SshMachine,
  login: SshLogin,
): { machine: SshMachine; declared: string[] } {
  const machine = { ...given, identity: canonicalIdentity(given.identity) };
  if (!Number.isInteger(machine.port) || machine.port < 1 || machine.port > 65_535) {
    throw new SshSettingError(`The port ${machine.port} is not a TCP port.`);
  }
  checkAccountName(login.account);
  if ('password' in login && /[\n\r]/u.test(login.password)) {
    throw new SshSettingError('The password holds a line break, which no prompt can take.');
  }
  if (machine.hostKeys.length === 0) {
    throw new SshSettingError(`No host key is declared for ${machine.identity}.`);
  }
  return { declared: [...new Set(machine.hostKeys.map(normalHostKey))], machine };
}

/** The account name an executor acts as. */
function accountOf(as: SshAccount, login: SshLogin): string {
  if (as === 'login') {
    return login.account;
  }
  if (as === 'root') {
    return 'root';
  }
  checkAccountName(as.account);
  return as.account;
}

/** The SHA-256 of a file on the Hub, in lower-case hexadecimal. */
async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of Bun.file(path).stream()) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

function copyRule(layout: InstallLayout): string {
  const owner = layout.owner === 'login' ? 'root or the login account' : 'root';
  return `The copy and its folders must belong to ${owner}, with no symbolic links or write access for the group or others.`;
}

/** Why the install failed, from what the script printed. */
function installFailure(
  identity: string,
  folder: string,
  layout: InstallLayout,
  installed: { stdout: string; stderr: string },
): string {
  switch (installed.stdout.trim()) {
    case 'mismatch': {
      return `The Hub did not install its build on ${identity}: the received bytes did not match the build.`;
    }
    case 'unsafe': {
      return `The Hub did not install its build on ${identity}: ${folder} or a folder above it is unsafe (${lastLine(installed.stderr)}). ${copyRule(layout)}`;
    }
    default: {
      return `The Hub could not install its build on ${identity}: ${lastLine(installed.stderr)}`;
    }
  }
}

/**
 * How every session starts its command: with the umask widened by 0022, then in `/`, then the
 * command itself, in place of the shell.
 */
const sessionScript = 'umask "$(printf %04o "$(( $(umask) | 022 ))")" && cd / && exec "$@"';

/** A layout's mode as the fixed programs take it. */
const modeWord = (mode: InstallLayout['mode']): string => `0${mode.toString(8)}`;

/** The last line `ssh` wrote to its error stream, which never holds a password. */
function lastLine(text: string): string {
  return (
    text
      .split('\n')
      .map((line) => line.trim())
      .findLast((line) => line !== '') ?? 'no message'
  );
}

/** The failure a master's error output names. */
function masterFailure(
  stderr: string,
  machine: SshMachine,
  login: SshLogin,
  firstContact: boolean,
): Error {
  if (
    /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|host key .* is known|No .* host key is known/iu.test(
      stderr,
    )
  ) {
    return new HostKeyRefusedError(
      firstContact
        ? `${machine.identity} offered a host key that is not among its declared keys. No credential was sent, and no key was pinned.`
        : `${machine.identity} offered a host key that is not pinned. No credential was sent.`,
    );
  }
  if (/Permission denied|Too many authentication failures|Authentication failed/iu.test(stderr)) {
    return new LoginRefusedError(
      `${machine.identity} refused the login of ${login.account}: ${lastLine(stderr)}`,
    );
  }
  return new SshConnectionError(
    `ssh could not connect to ${machine.identity}: ${lastLine(stderr)}`,
  );
}

/** Waits until the master's control socket exists or the master exits, whichever comes first. */
async function masterListening(
  master: SshProcess,
  socket: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const state = { exited: false };
  void (async () => {
    await master.exited;
    state.exited = true;
  })();
  const deadline = Date.now() + loginDeadlineMs;
  // oxlint-disable-next-line node/no-sync -- a check of the socket between waits.
  while (!state.exited && !existsSync(socket)) {
    if (signal?.aborted === true || Date.now() > deadline) {
      return false;
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- it waits, then looks again.
    await Bun.sleep(25);
  }
  return !state.exited;
}

type LoginOptions = Pick<SshConnectOptions, 'folder' | 'knownHostsFile' | 'signal'>;

/** Connect and pin once, before any work that depends on a build. */
async function openLogin(
  host: SshHost,
  given: SshMachine,
  login: SshLogin,
  options: LoginOptions,
  layout: InstallLayout,
): Promise<Transport> {
  const { declared, machine } = checkSettings(given, login);
  const knownHostsFile = resolve(host.cwd, options.knownHostsFile);
  const folder = resolve(host.cwd, options.folder);
  sshPathValue(knownHostsFile);
  sshPathValue(join(folder, firstContactKnownHosts));
  const keyLogin: SshLogin =
    'keyFile' in login
      ? { account: login.account, keyFile: resolve(host.cwd, login.keyFile) }
      : login;
  if ('keyFile' in keyLogin) {
    sshPathValue(keyLogin.keyFile);
  }

  const name = knownHostsName(machine.identity, machine.port);
  const pinned = pinnedKeys(await readKnownHosts(knownHostsFile), name);
  if (pinned.length > 0 && !sameKeys(pinned, declared)) {
    throw new HostKeyRefusedError(
      `The host keys declared for ${machine.identity} differ from the keys pinned for it. Nothing was sent; a pin changes only through its own action.`,
    );
  }
  const firstContact = pinned.length === 0;

  await mkdir(folder, { mode: 0o700, recursive: true });
  if ((await readdir(folder)).length > 0) {
    throw new SshSettingError(
      `The connection's folder ${folder} is not empty; each connection needs a folder of its own.`,
    );
  }
  await chmod(folder, 0o700);

  const env: Record<string, string> = { PATH: host.env.PATH ?? '/usr/bin:/bin' };
  let trustedKnownHosts = knownHostsFile;
  let master: SshProcess | undefined;
  let passwordServer: PasswordServer | undefined;
  try {
    if (firstContact) {
      trustedKnownHosts = join(folder, firstContactKnownHosts);
      await writeFile(trustedKnownHosts, knownHostsLines(name, declared), {
        flag: 'wx',
        mode: 0o600,
      });
    }
    const masterEnv = { ...env };
    if ('password' in keyLogin) {
      passwordServer = await servePassword(host, folder, keyLogin.password);
      masterEnv.SSH_ASKPASS = passwordServer.askpass;
      masterEnv.SSH_ASKPASS_REQUIRE = 'force';
    }
    master = startSsh(masterArguments(machine, keyLogin, trustedKnownHosts), {
      cwd: folder,
      env: masterEnv,
      input: { kind: 'none' },
    });
    const listening = await masterListening(master, join(folder, controlSocket), options.signal);
    await passwordServer?.stop();
    passwordServer = undefined;
    if (!listening) {
      master.kill();
      await master.exited;
      if (options.signal?.aborted === true) {
        throw new SshConnectionError(`The connection to ${machine.identity} was cancelled.`);
      }
      throw masterFailure(await master.stderr, machine, keyLogin, firstContact);
    }
    if (firstContact) {
      await pinKeys(knownHostsFile, name, declared, options.signal);
      await rm(trustedKnownHosts, { force: true });
      trustedKnownHosts = knownHostsFile;
    }
  } catch (error) {
    await passwordServer?.stop().catch(() => undefined);
    master?.kill();
    await master?.exited;
    await rm(folder, { force: true, recursive: true });
    throw options.signal?.aborted === true
      ? new SshConnectionError(`The connection to ${machine.identity} was cancelled.`)
      : error;
  }

  return new Transport({
    env,
    folder,
    knownHostsFile: trustedKnownHosts,
    layout,
    login: keyLogin,
    machine,
    master,
    signal: options.signal,
  });
}

/** Standalone inspection never looks up the build target or opens an executor. */
export async function inspectOverSsh(
  host: SshHost,
  machine: SshMachine,
  login: SshLogin,
  options: LoginOptions,
  needsFacts: readonly string[],
): Promise<Inventory> {
  const transport = await openLogin(host, machine, login, options, accountLayout);
  try {
    return await transport.inspect(needsFacts);
  } finally {
    await transport.close();
  }
}

/**
 * Opens a transport with a new login. Rejects with `HostKeyRefusedError` when the declared keys
 * differ from the pin, before `ssh` runs, or when the machine offers a key that is not trusted,
 * before a credential is sent; with `LoginRefusedError` when the login is refused; and with
 * `UnsupportedTargetError` when the Hub has no build for the machine's target.
 */
export async function openSshTransport(
  host: SshHost,
  given: SshMachine,
  login: SshLogin,
  options: SshConnectOptions,
  layout: InstallLayout = options.copy === 'login' ? accountLayout : systemLayout,
): Promise<SshTransport> {
  const transport = await openLogin(host, given, login, options, layout);
  // The signal may have fired before the transport listened to it, or fire while it reads.
  const cancelled = (): boolean => options.signal?.aborted === true;
  // Any value can be thrown, even undefined, so the failure is kept with a mark of its own.
  let failure: { error: unknown } | undefined;
  try {
    if (!cancelled()) {
      if (options.inspection) {
        const result = await transport
          .inspect(options.inspection.needsFacts)
          .catch((error: unknown) => {
            if (error instanceof InspectionFailedError) {
              return { error: error.message };
            }
            throw error;
          });
        options.inspection.report(result);
      }
      await transport.readTarget(options, host.cwd);
    }
  } catch (error) {
    failure = { error };
  }
  if (cancelled() || failure !== undefined) {
    await transport.close();
    throw cancelled()
      ? new SshConnectionError(`The connection to ${given.identity} was cancelled.`)
      : failure?.error;
  }
  return transport.handle();
}

/** Reject a large reply as it arrives, before buffering or decoding it in full. */
async function inspectionOutput(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  await stream.pipeTo(
    new WritableStream<Uint8Array>({
      write(chunk) {
        size += chunk.byteLength;
        if (size > maxInventoryBytes) {
          throw new InspectionFailedError('Inspection exceeded its output limit.');
        }
        chunks.push(chunk);
      },
    }),
    { signal },
  );
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

type TransportParts = {
  env: Record<string, string>;
  folder: string;
  knownHostsFile: string;
  layout: InstallLayout;
  login: SshLogin;
  machine: SshMachine;
  master: SshProcess;
  /** Cancels the transport, as `close` does, until it closes. */
  signal: AbortSignal | undefined;
};

/** One open transport: the master, the sessions over it, and what it learned of the machine. */
class Transport {
  readonly #parts: TransportParts;
  readonly #sessions = new Set<SshProcess>();
  readonly #privileges = new Map<string, Promise<Privilege>>();
  #target: BuildTarget | undefined;
  /** The login account's home and IDs, read when the installed copy is that account's own. */
  #login: { home: string; uid: number; gid: number } | undefined;
  #build: string | undefined;
  #buildSha256: Promise<string> | undefined;
  #masterExited = false;
  #closing: Promise<void> | undefined;
  /** Session starts run one at a time, so two never install at once. */
  #queue: Promise<undefined> = Promise.resolve(undefined);

  readonly #onAbort = (): void => {
    void this.close();
  };

  constructor(parts: TransportParts) {
    this.#parts = parts;
    parts.signal?.addEventListener('abort', this.#onAbort, { once: true });
    void this.#watchMaster();
  }

  async #watchMaster(): Promise<void> {
    await this.#parts.master.exited;
    this.#masterExited = true;
  }

  handle(): SshTransport {
    const target = this.#target;
    if (target === undefined) {
      throw new SshConnectionError('The transport has no build target.');
    }
    return {
      close: () => this.close(),
      copy: this.#parts.layout.owner === 'login' ? 'login' : 'root',
      installed: this.#installed(),
      startSession: (as, options) => this.#serialized(() => this.#startSession(as, options)),
      target,
    };
  }

  /** Read inventory as the login account without starting an executor (ADR-0049). */
  async inspect(needsFacts: readonly string[]): Promise<Inventory> {
    const { login, signal } = this.#parts;
    this.#assertOpen();
    if (signal?.aborted) {
      throw new SshConnectionError('The connection was cancelled.');
    }
    const child = this.#start(['/bin/sh', ...inspectionArgs(needsFacts)], { kind: 'none' });
    const deadline = AbortSignal.timeout(inspectionTimeoutMs);
    const stop = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const cancel = () => child.kill('SIGKILL');
    stop.addEventListener('abort', cancel, { once: true });
    try {
      const [data, code] = await Promise.all([inspectionOutput(child.stdout, stop), child.exited]);
      stop.throwIfAborted();
      this.#assertOpen();
      if (code === 255) {
        throw new SshConnectionError('The SSH session ended during inspection.');
      }
      if (code !== 0) {
        throw new InspectionFailedError('The inspection program failed.');
      }
      if ('password' in login && data.includes(login.password)) {
        throw new InspectionFailedError('Inspection returned sensitive data.');
      }
      return parseInspection(data, needsFacts, new Date().toISOString());
    } catch (error) {
      cancel();
      if (signal?.aborted) {
        throw new SshConnectionError('The connection was cancelled.');
      }
      if (deadline.aborted) {
        throw new InspectionFailedError('Inspection timed out.');
      }
      if (error instanceof InspectionFailedError || error instanceof SshConnectionError) {
        throw error;
      }
      // Neither the remote output nor a parser diagnostic belongs in the result.
      throw new InspectionFailedError('Inspection returned unreadable or incomplete data.');
    } finally {
      stop.removeEventListener('abort', cancel);
    }
  }

  /** Reads the machine's build target, and the Hub's build for it, a path from `cwd`. */
  async readTarget(options: SshConnectOptions, cwd: string): Promise<void> {
    const { machine } = this.#parts;
    const probe = await this.#run(['sh', '-c', targetProbeScript], { kind: 'none' });
    const read = probe.code === 0 ? parseTargetProbe(probe.stdout) : undefined;
    if (read === undefined) {
      throw new SshConnectionError(
        `The Hub could not read the build target of ${machine.identity}: ${lastLine(probe.stderr)}`,
      );
    }
    const target = buildTargetOf(read);
    if (target === undefined) {
      throw new UnsupportedTargetError(
        `handspike builds no Agent for ${machine.identity}, a ${read.os} ${read.arch} machine${read.musl ? ' with musl' : ''}${read.avx2 ? '' : ' without AVX2'}.`,
      );
    }
    const path = options.build(target);
    if (path === undefined) {
      throw new UnsupportedTargetError(
        `The Hub has no Agent build for ${target}, the build target of ${machine.identity}.`,
      );
    }
    this.#target = target;
    this.#build = resolve(cwd, path);
    if (this.#parts.layout.owner === 'login') {
      this.#login = await this.#readLogin();
    }
  }

  /** The login account's home and IDs, as its own shell reports them. */
  async #readLogin(): Promise<{ home: string; uid: number; gid: number }> {
    const { machine, login } = this.#parts;
    const read = await this.#run(['sh', '-c', String.raw`printf '%s\n' "$HOME"; id -u; id -g`], {
      kind: 'none',
    });
    const [home = '', uid = '', gid = ''] = read.stdout.split('\n');
    if (
      read.code !== 0 ||
      !home.startsWith('/') ||
      !/^\d+$/u.test(uid) ||
      !/^\d+$/u.test(gid) ||
      Number(uid) === 0
    ) {
      throw new SshConnectionError(
        Number(uid) === 0 && read.code === 0
          ? `${login.account} on ${machine.identity} is root, which never holds its own copy of the executor.`
          : `The Hub could not read the home of ${login.account} on ${machine.identity}: ${lastLine(read.stderr)}`,
      );
    }
    return { gid: Number(gid), home, uid: Number(uid) };
  }

  /** The owner's IDs the installed copy must have. */
  #owner(): { uid: number; gid: number } {
    const { owner } = this.#parts.layout;
    if (owner !== 'login') {
      return owner;
    }
    if (this.#login === undefined) {
      throw new SshConnectionError('The transport has not read the login account.');
    }
    return { gid: this.#login.gid, uid: this.#login.uid };
  }

  /** The folder of the installed copy on this machine. */
  #folder(): string {
    return this.#parts.layout.folder(this.#system(), this.#login?.home ?? '');
  }

  close(): Promise<void> {
    this.#closing ??= this.#close();
    return this.#closing;
  }

  async #close(): Promise<void> {
    const { master, folder, signal } = this.#parts;
    signal?.removeEventListener('abort', this.#onAbort);
    // Sessions first, so a setup step that stalls (an install, a hash read, a sudo check) never
    // keeps a running session from its end of input. Ending the master then ends any such step,
    // whose start sees the connection closed.
    for (const session of this.#sessions) {
      session.end();
    }
    await Promise.all([...this.#sessions].map((session) => session.exited));
    if (!this.#masterExited) {
      await this.#exitMaster().catch(() => undefined);
    }
    master.kill();
    await master.exited;
    await this.#queue;
    await rm(folder, { force: true, recursive: true });
  }

  async #serialized<T>(step: () => Promise<T>): Promise<T> {
    const before = this.#queue;
    const turn = Promise.withResolvers<undefined>();
    this.#queue = turn.promise;
    try {
      await before;
      return await step();
    } finally {
      turn.resolve(undefined);
    }
  }

  #system(): 'darwin' | 'linux' {
    if (this.#target === undefined) {
      throw new SshConnectionError('The transport has no build target.');
    }
    return targetSystem(this.#target);
  }

  #installed(): string {
    return `${this.#folder()}/${this.#parts.layout.name}`;
  }

  #assertOpen(): void {
    if (this.#closing !== undefined) {
      throw new SshConnectionError(`The connection to ${this.#parts.machine.identity} is closed.`);
    }
    if (this.#masterExited) {
      throw new SshConnectionError(`The connection to ${this.#parts.machine.identity} was lost.`);
    }
  }

  /** Starts `ssh` with one command over the master. */
  #start(words: readonly string[], input: SshInput): SshProcess {
    const { env, folder, knownHostsFile, login, machine } = this.#parts;
    return startSsh(sessionArguments(machine, login, knownHostsFile, shellCommand(words)), {
      cwd: folder,
      env,
      input,
    });
  }

  /** Runs one command over the master to its end. */
  async #run(words: readonly string[], input: SshInput): Promise<Finished> {
    this.#assertOpen();
    const child = this.#start(words, input);
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      child.stderr,
      child.exited,
    ]);
    return { code, stderr, stdout };
  }

  /** Asks the master to exit, through its control socket. */
  async #exitMaster(): Promise<number> {
    const { env, folder, knownHostsFile, login, machine } = this.#parts;
    const child = startSsh(exitArguments(machine, login, knownHostsFile), {
      cwd: folder,
      env,
      input: { kind: 'none' },
    });
    await new Response(child.stdout).text();
    return child.exited;
  }

  /** The words that run a command as the account, found once per account. */
  #privilege(as: SshAccount): Promise<Privilege> {
    const { layout, login, machine } = this.#parts;
    const account = accountOf(as, login);
    if (account === login.account) {
      return Promise.resolve({ passwordLine: false, prefix: [] });
    }
    if (layout.owner === 'login') {
      // A copy the login account can change never runs as another account, root least of all.
      return Promise.reject(
        new ElevationRefusedError(
          `The Hub runs the executor on ${machine.identity} from ${login.account}'s own copy, so it acts only as ${login.account}, never as ${account}.`,
        ),
      );
    }
    let found = this.#privileges.get(account);
    if (found === undefined) {
      found = this.#forgottenOnFailure(account);
      this.#privileges.set(account, found);
    }
    return found;
  }

  /** Finds the account's privilege, and forgets a failed search so the next start tries again. */
  async #forgottenOnFailure(account: string): Promise<Privilege> {
    try {
      return await this.#findPrivilege(account);
    } catch (error) {
      this.#privileges.delete(account);
      throw error;
    }
  }

  async #findPrivilege(account: string): Promise<Privilege> {
    const { login, machine } = this.#parts;
    // Always named: a sudoers `runas_default` would otherwise choose the account for root.
    const target = ['-u', account];
    if (login.account === 'root') {
      return { passwordLine: false, prefix: ['sudo', '-n', ...target, '-H', '--'] };
    }
    // `-k` ignores a cached sudo credential, so the check holds only where sudo asks for no
    // password at all, and a password line never reaches the command.
    const passwordless = await this.#run(
      ['sudo', '-k', '-n', ...target, '-H', '--', '/bin/sh', '-c', ':'],
      {
        kind: 'none',
      },
    );
    if (passwordless.code === 0) {
      return { passwordLine: false, prefix: ['sudo', '-n', ...target, '-H', '--'] };
    }
    if (!('password' in login)) {
      throw new SudoRefusedError(
        `${login.account} on ${machine.identity} cannot act as ${account}: its sudo asks for a password, and the login is a key.`,
      );
    }
    // `-k` makes sudo read the password line every time, and only that line: the rest of the
    // input reaches the command as it was sent.
    const prefix = ['sudo', '-S', '-k', '-p', '', ...target, '-H', '--'];
    const withPassword = await this.#run([...prefix, '/bin/sh', '-c', ':'], {
      bytes: `${login.password}\n`,
      kind: 'bytes',
    });
    if (withPassword.code !== 0) {
      throw new SudoRefusedError(
        `${login.account} on ${machine.identity} cannot act as ${account}: sudo refused its password.`,
      );
    }
    return { passwordLine: true, prefix };
  }

  /**
   * Runs a program as the account through sudo, with the password line first when sudo asks for
   * one, then the file given as input, if any.
   */
  async #runAs(as: SshAccount, words: readonly string[], file?: string): Promise<Finished> {
    const privilege = await this.#privilege(as);
    const { login } = this.#parts;
    const passwordLine =
      privilege.passwordLine && 'password' in login ? `${login.password}\n` : undefined;
    if (file !== undefined) {
      if (!(await Bun.file(file).exists())) {
        throw new SshConnectionError(`The Hub's build ${file} is no longer there.`);
      }
      return this.#run([...privilege.prefix, ...words], {
        before: passwordLine ?? '',
        kind: 'file',
        path: file,
      });
    }
    return this.#run(
      [...privilege.prefix, ...words],
      passwordLine === undefined ? { kind: 'none' } : { bytes: passwordLine, kind: 'bytes' },
    );
  }

  /** The installed copy's SHA-256, `missing`, or `unsafe`. */
  async #readInstalled(): Promise<string> {
    const { layout, machine } = this.#parts;
    const system = this.#system();
    const read = await this.#run(
      [
        'sh',
        '-c',
        checkScript,
        'sh',
        this.#folder(),
        layout.name,
        String(this.#owner().uid),
        modeWord(layout.mode),
        ...hashProgram(system),
      ],
      { kind: 'none' },
    );
    const answer = read.stdout.trim();
    if (read.code !== 0 || answer === '') {
      throw new SshConnectionError(
        `The Hub could not read the installed copy on ${machine.identity}: ${lastLine(read.stderr)}`,
      );
    }
    return answer;
  }

  /** Makes the installed copy the Hub's build, byte for byte, checked after it is in place. */
  async #ensureInstalled(): Promise<void> {
    const { layout, machine } = this.#parts;
    const build = this.#build;
    if (build === undefined) {
      throw new SshConnectionError('The transport has no build.');
    }
    this.#buildSha256 ??= fileSha256(build);
    const want = await this.#buildSha256;
    if ((await this.#readInstalled()) === want) {
      return;
    }
    // The build goes to root on sudo's input, after any password line, so it never sits in a file
    // the login account could swap before root reads it. A copy of the login account's own is
    // installed by that account, through no sudo.
    const system = this.#system();
    const owner = this.#owner();
    const installed = await this.#runAs(
      layout.owner === 'login' ? 'login' : 'root',
      [
        '/bin/sh',
        '-c',
        installScript,
        'sh',
        this.#folder(),
        layout.name,
        String(owner.uid),
        String(owner.gid),
        want,
        modeWord(layout.mode),
        ...hashProgram(system),
      ],
      build,
    );
    if (installed.code !== 0) {
      throw new SshConnectionError(
        installFailure(machine.identity, this.#folder(), layout, installed),
      );
    }
    const after = await this.#readInstalled();
    if (after !== want) {
      throw new SshConnectionError(
        after === 'unsafe'
          ? `The installed copy on ${machine.identity} or a folder above it is unsafe after the install. ${copyRule(layout)}`
          : `The installed copy on ${machine.identity} does not have the build's SHA-256 after the install.`,
      );
    }
  }

  /** Drops a session from the open ones once it ends. */
  async #forgetOnExit(session: SshProcess): Promise<void> {
    await session.exited;
    this.#sessions.delete(session);
  }

  async #startSession(as: SshAccount, options: SessionOptions | undefined): Promise<Channel> {
    this.#assertOpen();
    const privilege = await this.#privilege(as);
    await this.#ensureInstalled();
    this.#assertOpen();
    const installed = this.#installed();
    const command = options?.command?.(installed) ?? [installed, 'executor'];
    // The command starts in `/`, which every account may enter: it would otherwise inherit the
    // login account's home, which another account the executor acts as may not enter, and a run
    // given no working folder would then fail to start. The change of folder runs after sudo, as
    // the account itself, so neither how sudo is found nor a sudoers working folder undoes it.
    // Its umask takes group and others' write away, as sudo's default does for the account it runs
    // a command as, so what the command makes is the same whether the Hub logged in as the account
    // or reached it through sudo; a login shell's umask, such as Debian's 0002, would otherwise
    // leave folders the Agent refuses to keep its state in.
    const session = this.#start(
      [...privilege.prefix, '/bin/sh', '-c', sessionScript, 'sh', ...command],
      { kind: 'stream' },
    );
    this.#sessions.add(session);
    void this.#forgetOnExit(session);
    const { login } = this.#parts;
    if (privilege.passwordLine && 'password' in login) {
      session.write(`${login.password}\n`);
    }
    return {
      end: () => {
        session.end();
      },
      lines: linesOf(session.stdout),
      send: (line) => {
        session.write(`${line}\n`);
      },
    };
  }
}
