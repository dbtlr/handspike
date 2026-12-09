import { existsSync, statSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { hashFiles } from '../capture/files.js';

// The Fleet configuration repository is a folder on the machine handspike runs on, not a machine
// capture reads, so its readers use `node:fs`. Capture reads through an executor (`capture/files`).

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

/** A hash over every file below a directory, by relative path and content. Stable across runs. */
export async function hashDir(dir: string): Promise<string> {
  return hashFiles(await readTree(dir));
}
