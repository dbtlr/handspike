import { randomBytes } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat as statFollowing,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import type { Host as LoomHost } from '@loomcli/core';

import { commandEnv } from './env.js';
import type { Executor, FileInfo } from './executor.js';

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/**
 * Runs `read`, turning "nothing is there" into null and rethrowing every other error. A file where
 * the path needs a folder (`ENOTDIR`) means nothing is at the path, too.
 */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (codeOf(error) === 'ENOENT' || codeOf(error) === 'ENOTDIR') {
      return null;
    }
    throw error;
  }
}

async function stat(path: string, options?: { follow?: boolean }): Promise<FileInfo | null> {
  const info = await orNull(() => (options?.follow === true ? statFollowing(path) : lstat(path)));
  if (info === null) {
    return null;
  }
  const type = info.isSymbolicLink()
    ? 'symlink'
    : info.isFile()
      ? 'file'
      : info.isDirectory()
        ? 'directory'
        : 'other';
  return {
    type,
    mode: info.mode & 0o7777,
    linkTarget: type === 'symlink' ? await readlink(path) : null,
  };
}

/** Where the entry at the path really is: its folder's real path, its own name not followed. */
async function placeOf(path: string): Promise<string> {
  return join(await realpath(dirname(path)), basename(path));
}

async function writeAtomically(
  path: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.handspike-${randomBytes(4).toString('hex')}`;
  try {
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * The file methods over node:fs; `run` starts programs, which differs by where the executor runs.
 */
export function createLocalExecutor(home: string, run: Executor['run']): Executor {
  return {
    home,
    run,
    readFile: async (path) => {
      const bytes = await orNull(() => readFile(path));
      return bytes === null ? null : new Uint8Array(bytes);
    },
    stat,
    list: async (path) => {
      try {
        return (await readdir(path)).toSorted();
      } catch (error) {
        // A file at the path itself is an error; one on the way to it means nothing is there.
        if (
          codeOf(error) === 'ENOENT' ||
          (codeOf(error) === 'ENOTDIR' && (await stat(path, { follow: true })) === null)
        ) {
          return null;
        }
        throw error;
      }
    },
    writeFile: writeAtomically,
    copy: async (from, to) => {
      const existing = await stat(to);
      if (existing !== null && !(existing.type === 'file' && (await stat(from))?.type === 'file')) {
        throw new Error(`EEXIST: ${to} already exists`);
      }
      await mkdir(dirname(to), { recursive: true });
      await cp(from, to, { recursive: true, verbatimSymlinks: true });
    },
    move: async (from, to) => {
      // A missing source rejects here, before the target is removed.
      const source = await lstat(from);
      const target = await orNull(() => lstat(to));
      if (target !== null && target.dev === source.dev && target.ino === source.ino) {
        return;
      }
      // Removing an ancestor of the source removes the source, and renaming a folder into itself
      // fails once the target is gone. The target need not exist, so each path is compared as its
      // folder's real path plus its name.
      const [fromPlace, toPlace] = await Promise.all([placeOf(from), placeOf(to)]);
      if (fromPlace.startsWith(`${toPlace}/`) || toPlace.startsWith(`${fromPlace}/`)) {
        throw new Error(`EINVAL: ${to} contains ${from} or lies inside it`);
      }
      await rm(to, { recursive: true, force: true });
      await rename(from, to);
    },
    remove: async (path) => {
      await orNull(() => rm(path, { recursive: true, force: true }));
    },
  };
}

/** The executor for this machine: file changes through node:fs, programs through Loom's spawn. */
export function localExecutor(loom: LoomHost, signal: AbortSignal): Executor {
  return createLocalExecutor(loom.home, async (program, args, options) => {
    let exit;
    try {
      const env = commandEnv(loom.env, loom.home, options?.env);
      const cwd = options?.cwd;
      const input = options?.input;
      exit = await loom.spawn(program, [...args], {
        ...(cwd === undefined ? {} : { cwd }),
        env,
        ...(input === undefined ? {} : { input }),
        signal,
      }).exited;
    } catch {
      return undefined;
    }
    if (exit.kind !== 'exited') {
      return undefined;
    }
    return { code: exit.code, stdout: exit.stdout.text, stderr: exit.stderr.text };
  });
}
