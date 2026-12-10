import { createHash } from 'node:crypto';
import { relative } from 'node:path';

import { readText as readExecutorText, resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { redactText } from './redact.js';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** `/Users/me/.zshrc` → `~/.zshrc`, so state reads the same on every host. */
export function tilde(home: string, path: string): string {
  const rel = relative(home, path);
  return rel.startsWith('..') ? path : rel === '' ? '~' : `~/${rel}`;
}

// Every read below takes a path as an executor does: absolute, or home-relative (`~/.zshrc`), and
// goes through the path rule (ADR-0034). Capture reads files only through these, so what it sees
// is the tree of the machine the executor acts on.

/**
 * A file's text, as the executor's `readText` decodes it, or undefined when it is missing or
 * cannot be read as a file: capture records what it cannot read as absent.
 */
export async function readText(executor: Executor, path: string): Promise<string | undefined> {
  try {
    return (await readExecutorText(executor, resolvePath(executor, path))) ?? undefined;
  } catch {
    return undefined;
  }
}

/** A JSON file's value. Missing and empty files (some tools create one empty) are undefined. */
export async function readJson(executor: Executor, path: string): Promise<unknown> {
  const text = await readText(executor, path);
  if (text === undefined || text.trim() === '') {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // The parser's message quotes the text it stopped at, which can be a credential.
    throw new Error(`${path} is not valid JSON`);
  }
}

/**
 * Where a path leads on the machine, home-relative, with every link on the way followed, in the
 * path and in the home alike. Two paths that reach one folder give the same text.
 */
export async function onDisk(executor: Executor, path: string): Promise<string> {
  const real = await executor.physicalPath(resolvePath(executor, path), { follow: true });
  return tilde(await executor.physicalPath(resolvePath(executor, '~'), { follow: true }), real);
}

/**
 * Whether a folder, or a link that leads to one, is at the path. A path that cannot be followed,
 * such as a link into a folder the account cannot search or a link loop, is not one, so one such
 * entry never fails the capture of the others.
 */
export async function isDir(executor: Executor, path: string): Promise<boolean> {
  try {
    return (
      (await executor.stat(resolvePath(executor, path), { follow: true }))?.type === 'directory'
    );
  } catch {
    return false;
  }
}

/** Names in a directory, sorted, without dot entries unless asked. Empty when the directory is missing. */
export async function entries(
  executor: Executor,
  dir: string,
  { dots = false } = {},
): Promise<string[]> {
  if (!(await isDir(executor, dir))) {
    return [];
  }
  const names = (await executor.list(resolvePath(executor, dir))) ?? [];
  return names.filter((name) => dots || !name.startsWith('.')).toSorted();
}

/** Ends the key of a dangling link in `readTree`'s map. A file name has no `/`, so no file's key ends so. */
const danglingLinkSuffix = '/';

/**
 * Every file below a directory, by `/`-separated relative path, in walk order. A link that leads
 * to nothing is not followed: its key is the path plus a `/`, and its bytes are the link text.
 */
export async function readTree(executor: Executor, dir: string): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  async function walk(current: string, prefix: string): Promise<void> {
    for (const name of (await executor.list(resolvePath(executor, current))) ?? []) {
      const path = childPath(current, name);
      const info = await executor.stat(resolvePath(executor, path), { follow: true });
      if (info === null) {
        // A link that leads to nothing is read, not followed: it enters the map by its link text,
        // under a key no file can have, so it never matches a file holding the same bytes.
        const link = await executor.stat(resolvePath(executor, path));
        if (link?.type !== 'symlink') {
          throw new Error(`ENOENT: ${path} vanished while it was read`);
        }
        files.set(
          `${prefix}${name}${danglingLinkSuffix}`,
          new TextEncoder().encode(link.linkTarget ?? ''),
        );
        continue;
      }
      if (info.type === 'directory') {
        await walk(path, `${prefix}${name}/`);
      } else {
        const bytes = await executor.readFile(resolvePath(executor, path));
        if (bytes === null) {
          throw new Error(`ENOENT: ${path} is a link that leads to nothing`);
        }
        files.set(`${prefix}${name}`, bytes);
      }
    }
  }
  await walk(dir, '');
  return files;
}

/** Orders paths as a sorted walk visits them: folder by folder, not as whole strings. */
function walkOrder(a: string, b: string): number {
  const x = a.split('/');
  const y = b.split('/');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] !== y[i]) {
      return (x[i] ?? '') < (y[i] ?? '') ? -1 : 1;
    }
  }
  return x.length - y.length;
}

/** A hash over a set of files, by relative path and content. Equal to `hashDir` of a folder holding them. */
export function hashFiles(files: ReadonlyMap<string, Uint8Array>): string {
  const hash = createHash('sha256');
  for (const path of [...files.keys()].toSorted(walkOrder)) {
    hash
      .update(path)
      .update('\0')
      .update(files.get(path) ?? new Uint8Array())
      .update('\0');
  }
  return hash.digest('hex');
}

/** One text file as state records it: present or not, its hash, and its redacted content. */
export type CapturedFile = {
  path: string;
  exists: boolean;
  sha256?: string;
  content?: string;
};

/**
 * A config file the layers own, as the files provider records it. A file carries its `size`, and
 * its `sha256` and `content` unless it is past the provider's bound, when it has only `size`. What
 * is not a file is recorded by `type`: `directory`, `symlink` (with its `linkTarget`, unfollowed),
 * or `other`. A record with no `type` is a file.
 */
export type CapturedOwnedFile = CapturedFile & {
  size?: number;
  type?: 'directory' | 'symlink' | 'other';
  linkTarget?: string;
  executable?: boolean;
};

/**
 * The hash is of the bytes on disk, which is what a formula's probe of the file hashes, so a file
 * that is not valid UTF-8 has one hash in the plan and in the run. Only the content shown is
 * decoded as text.
 */
export async function captureFile(executor: Executor, path: string): Promise<CapturedFile> {
  const declared = path.startsWith('~') ? path : tilde(executor.home, path);
  let bytes: Uint8Array | null;
  try {
    bytes = await executor.readFile(resolvePath(executor, path));
  } catch {
    return { path: declared, exists: false };
  }
  if (bytes === null) {
    return { path: declared, exists: false };
  }
  return {
    path: declared,
    exists: true,
    sha256: sha256(bytes),
    content: redactText(new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)),
  };
}
