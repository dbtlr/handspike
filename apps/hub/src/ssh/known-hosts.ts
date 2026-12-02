import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';

import { HostKeyRefusedError, SshConnectionError, SshSettingError } from './errors.js';

// The Hub's known-hosts file (ADR-0045): the host keys pinned at first contact. The Hub writes it
// and nothing else does, so it reads only the plain lines it writes, `<host> <type> <base64>`.

/** How OpenSSH names a machine in a known-hosts line: the identity, bracketed with a port not 22. */
export function knownHostsName(identity: string, port: number): string {
  return port === 22 ? identity : `[${identity}]:${port}`;
}

/**
 * A declared host key in the one form the Hub compares and writes: `<type> <base64>`. Throws
 * `SshSettingError` for anything else, such as a key with a comment or a second line.
 */
export function normalHostKey(declared: string): string {
  const fields = declared.trim().split(/[ \t]+/u);
  const [type, key] = fields;
  if (
    fields.length !== 2 ||
    type === undefined ||
    key === undefined ||
    !/^[A-Za-z0-9@.-]+$/u.test(type) ||
    !/^[A-Za-z0-9+/]+={0,2}$/u.test(key)
  ) {
    throw new SshSettingError(
      'A declared host key is not "<type> <base64>" as a known_hosts line holds it.',
    );
  }
  return `${type} ${key}`;
}

/** The keys a known-hosts text pins for a machine's name, each `<type> <base64>`. */
export function pinnedKeys(text: string, name: string): string[] {
  const keys: string[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/[ \t]+/u);
    const [hosts, type, key] = fields;
    if (hosts === undefined || type === undefined || key === undefined) {
      continue;
    }
    if (hosts.startsWith('#') || hosts.startsWith('@')) {
      continue;
    }
    if (hosts.split(',').includes(name)) {
      keys.push(`${type} ${key}`);
    }
  }
  return keys;
}

/** Whether two lists hold the same keys, in any order. */
export function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  const a = new Set(left);
  const b = new Set(right);
  return a.size === b.size && [...a].every((key) => b.has(key));
}

/** The lines that trust exactly these keys for a machine's name. */
export function knownHostsLines(name: string, keys: readonly string[]): string {
  return keys.map((key) => `${name} ${key}\n`).join('');
}

/** The known-hosts file's text, or the empty string when it does not exist yet. */
export async function readKnownHosts(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

/** How long a pin waits for another Hub process to release the known-hosts file's lock. */
const lockWaitMs = 30_000;

/** Each known-hosts file's pins in this process, one after another. */
const pinning = new Map<string, Promise<undefined>>();

/** Waits for the promise, or rejects with the signal's reason as soon as it aborts. */
async function unlessAborted(
  promise: Promise<unknown>,
  signal: AbortSignal | undefined,
): Promise<void> {
  signal?.throwIfAborted();
  if (signal === undefined) {
    await promise;
    return;
  }
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => {
    aborted.reject(signal.reason);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Pins keys for a machine's name. Pins to one file run one at a time, in this process and across
 * Hub processes, which hold the lock file `<file>.lock` while they pin; a lock file left by a Hub
 * process on this machine that has exited is taken over. Inside the lock it reads
 * the file again: when keys were pinned for the name meanwhile, it writes nothing if they are these
 * keys, and rejects with `HostKeyRefusedError` if they differ. Otherwise it writes the file again
 * with the new lines added, through a new file beside it that replaces it, so a reader never sees
 * half a file. The signal stops its wait for the lock at once, and it then pins nothing.
 */
export async function pinKeys(
  file: string,
  name: string,
  keys: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  const before = pinning.get(file);
  const turn = Promise.withResolvers<undefined>();
  // A later pin waits for this one's turn and for every pin before it, even when this one stops
  // waiting because it was cancelled.
  const mine = bothDone(before, turn.promise);
  pinning.set(file, mine);
  try {
    await unlessAborted(before ?? Promise.resolve(), signal);
    await pinLocked(file, name, keys, signal);
  } finally {
    turn.resolve(undefined);
    void forgetWhenDone(file, mine);
  }
}

/** Settles once the pin before, if any, and this pin's turn are both done. */
async function bothDone(
  before: Promise<undefined> | undefined,
  turn: Promise<undefined>,
): Promise<undefined> {
  await before;
  await turn;
  return undefined;
}

/** Drops a file's queue of pins once its last pin is done. */
async function forgetWhenDone(file: string, last: Promise<undefined>): Promise<void> {
  await last;
  if (pinning.get(file) === last) {
    pinning.delete(file);
  }
}

async function pinLocked(
  file: string,
  name: string,
  keys: readonly string[],
  signal: AbortSignal | undefined,
): Promise<void> {
  const lock = `${file}.lock`;
  await takeLock(lock, signal);
  try {
    const before = await readKnownHosts(file);
    const pinned = pinnedKeys(before, name);
    if (pinned.length > 0) {
      if (sameKeys(pinned, keys)) {
        return;
      }
      throw new HostKeyRefusedError(
        `Other host keys were pinned for ${name} while the Hub first contacted it. Nothing was pinned; a pin changes only through its own action.`,
      );
    }
    const separator = before === '' || before.endsWith('\n') ? '' : '\n';
    const next = `${file}.${randomBytes(6).toString('hex')}.new`;
    try {
      await writeFile(next, `${before}${separator}${knownHostsLines(name, keys)}`, {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(next, file);
    } catch (error) {
      await rm(next, { force: true });
      throw error;
    }
  } finally {
    await rm(lock, { force: true });
  }
}

// Loom 0.20's host can name neither the Hub's own process nor tell whether another process runs, so
// the lock file's holder is read from `process` here.

/** What a lock file holds: the holder's process ID and the name of the machine it runs on. */
function lockHolder(): string {
  // oxlint-disable-next-line @loomcli/host-bypass -- the host has no process ID (see above).
  return `${process.pid} ${hostname()}\n`;
}

/** Whether the process with this ID is running on this machine. */
function running(pid: number): boolean {
  try {
    // oxlint-disable-next-line @loomcli/host-bypass -- the host cannot signal a process.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it runs, as another account.
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH');
  }
}

/**
 * Whether the lock file was left by a Hub process on this machine that has exited. A lock file
 * that cannot be read as a holder, as while its holder is still writing it, or whose holder runs
 * on another machine, is never left.
 */
async function leftBehind(lock: string): Promise<boolean> {
  const text = await readFile(lock, 'utf8').catch(() => '');
  const match = /^(\d+) (.+)\n$/u.exec(text);
  if (match === null) {
    return false;
  }
  const [, pid = '', machine] = match;
  return machine === hostname() && !running(Number(pid));
}

/**
 * Removes the lock file when its holder has exited. One waiter at a time does so, holding
 * `<lock>.takeover`: only a takeover removes a lock file whose holder has exited, so the file it
 * checked is still the one it removes.
 */
async function takeOverLeft(lock: string): Promise<void> {
  const takeover = `${lock}.takeover`;
  try {
    await writeFile(takeover, lockHolder(), { flag: 'wx', mode: 0o600 });
  } catch {
    return;
  }
  try {
    if (await leftBehind(lock)) {
      await rm(lock, { force: true });
    }
  } finally {
    await rm(takeover, { force: true });
  }
}

/**
 * Makes the lock file, waiting while another process holds it, and taking it over from a Hub
 * process on this machine that exited holding it. Stops waiting as soon as the signal aborts.
 */
async function takeLock(lock: string, signal: AbortSignal | undefined): Promise<void> {
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    signal?.throwIfAborted();
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
      await writeFile(lock, lockHolder(), { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
    if (await leftBehind(lock)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
      await takeOverLeft(lock);
      continue;
    }
    if (Date.now() > deadline) {
      throw new SshConnectionError(
        `The Hub could not pin host keys: the lock file ${lock} stayed in place for ${lockWaitMs / 1000} seconds. Remove it if no Hub process is running.`,
      );
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
    await unlessAborted(Bun.sleep(20), signal);
  }
}
