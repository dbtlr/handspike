import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';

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

/**
 * Pins keys for a machine's name. Pins to one file run one at a time, in this process and across
 * Hub processes, which hold the lock file `<file>.lock` while they pin. Inside the lock it reads
 * the file again: when keys were pinned for the name meanwhile, it writes nothing if they are these
 * keys, and rejects with `HostKeyRefusedError` if they differ. Otherwise it writes the file again
 * with the new lines added, through a new file beside it that replaces it, so a reader never sees
 * half a file.
 */
export async function pinKeys(file: string, name: string, keys: readonly string[]): Promise<void> {
  const before = pinning.get(file);
  const turn = Promise.withResolvers<undefined>();
  pinning.set(file, turn.promise);
  try {
    await before;
    await pinLocked(file, name, keys);
  } finally {
    turn.resolve(undefined);
    if (pinning.get(file) === turn.promise) {
      pinning.delete(file);
    }
  }
}

async function pinLocked(file: string, name: string, keys: readonly string[]): Promise<void> {
  const lock = `${file}.lock`;
  await takeLock(lock);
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

/** Makes the lock file, waiting while another process holds it. */
async function takeLock(lock: string): Promise<void> {
  const deadline = Date.now() + lockWaitMs;
  for (;;) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
      await writeFile(lock, '', { flag: 'wx', mode: 0o600 });
      return;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
        throw error;
      }
    }
    if (Date.now() > deadline) {
      throw new SshConnectionError(
        `The Hub could not pin host keys: the lock file ${lock} stayed in place for ${lockWaitMs / 1000} seconds. Remove it if no Hub process is running.`,
      );
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- it tries, waits, then tries again.
    await Bun.sleep(20);
  }
}
