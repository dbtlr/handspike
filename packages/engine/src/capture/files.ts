import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { redactText } from './redact.js';

export function sha256(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** `/Users/me/.zshrc` → `~/.zshrc`, so state reads the same on every host. */
export function tilde(home: string, path: string): string {
  const rel = relative(home, path);
  return rel.startsWith('..') ? path : rel === '' ? '~' : `~/${rel}`;
}

export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** A JSON file's value. Missing and empty files (some tools create one empty) are undefined. */
export async function readJson(path: string): Promise<unknown> {
  const text = await readText(path);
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
 * Where a path leads on disk, home-relative, with every link on the way followed, in the path
 * and in the home alike. Two paths that reach one folder give the same text.
 */
export async function onDisk(home: string, path: string): Promise<string> {
  return tilde(await realpath(home), await realpath(path));
}

export const isDir = (path: string): boolean => existsSync(path) && statSync(path).isDirectory();

/** Names in a directory, sorted, without dot entries unless asked. Empty when the directory is missing. */
export async function entries(dir: string, { dots = false } = {}): Promise<string[]> {
  if (!isDir(dir)) {
    return [];
  }
  return (await readdir(dir)).filter((name) => dots || !name.startsWith('.')).toSorted();
}

/** Every file below a directory, by `/`-separated relative path, in walk order. */
export async function readTree(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function walk(current: string): Promise<void> {
    for (const name of (await readdir(current)).toSorted()) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) {
        await walk(path);
      } else {
        files.set(relative(dir, path).split(sep).join('/'), await readFile(path));
      }
    }
  }
  await walk(dir);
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

/** A hash over every file below a directory, by relative path and content. Stable across runs. */
export async function hashDir(dir: string): Promise<string> {
  return hashFiles(await readTree(dir));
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
export async function captureFile(home: string, path: string): Promise<CapturedFile> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch {
    return { path: tilde(home, path), exists: false };
  }
  return {
    path: tilde(home, path),
    exists: true,
    sha256: sha256(bytes),
    content: redactText(bytes.toString('utf8')),
  };
}
