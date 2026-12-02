import { chmod, lstat, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import type { Host } from '@loomcli/core';

// The Hub's own SSH key pair (ADR-0010, ADR-0033): one ed25519 pair, made on the Hub by
// `ssh-keygen` the first time it is needed, in the Hub's SSH folder, whose private half never
// leaves the Hub. Every machine the Hub adopts authorizes the public half for the Hub's account.

/** The Hub's key pair: the private key's file, and the public key's line for authorized_keys. */
export type HubKey = { readonly keyFile: string; readonly publicKey: string };

/** The comment `ssh-keygen` writes on the Hub's public key. */
export const hubKeyComment = 'handspike-hub';

/**
 * The Hub's key pair in `folder`, made first when either half is missing. The folder is made, or
 * kept, with mode 0700. Making the pair holds a lock, under which both halves are looked for
 * again, so two adoptions never make two pairs. A private key without its public half is refused,
 * never replaced.
 */
export async function hubKey(host: Pick<Host, 'spawn'>, folder: string): Promise<HubKey> {
  await mkdir(folder, { mode: 0o700, recursive: true });
  await chmod(folder, 0o700);
  const keyFile = join(folder, 'id_ed25519');
  if (!(await pairPresent(keyFile))) {
    await makeKey(host, folder, keyFile);
  }
  const publicKey = (await readFile(`${keyFile}.pub`, 'utf8')).trim();
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+( .*)?$/u.test(publicKey) || publicKey.includes('\n')) {
    throw new Error(`The Hub's public key at ${keyFile}.pub is not one ed25519 key line.`);
  }
  return { keyFile, publicKey };
}

async function makeKey(host: Pick<Host, 'spawn'>, folder: string, keyFile: string): Promise<void> {
  const lock = takeExclusiveLock(join(folder, 'key.lock'));
  if (lock === undefined) {
    throw new Error(`Another Hub process is making the Hub's key in ${folder}; try again.`);
  }
  try {
    if (await pairPresent(keyFile)) {
      return;
    }
    if (await exists(keyFile)) {
      throw new Error(
        `The Hub's private key ${keyFile} has no public half beside it. Remove it to make a new pair, or restore ${keyFile}.pub.`,
      );
    }
    const made = await host.spawn(
      'ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-C', hubKeyComment, '-f', keyFile],
      { stdout: 'ignore' },
    ).exited;
    if (made.kind !== 'exited' || made.code !== 0) {
      const why = made.kind === 'exited' ? made.stderr.text.trim() : made.kind;
      throw new Error(`ssh-keygen could not make the Hub's key at ${keyFile}: ${why}`);
    }
  } finally {
    lock.release();
  }
}

// Whether both halves of the pair are there: a pair another process is still making is not.
async function pairPresent(keyFile: string): Promise<boolean> {
  return (await exists(keyFile)) && exists(`${keyFile}.pub`);
}

// Whether anything is at `path`, a link included.
async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}
