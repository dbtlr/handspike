import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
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

const sameEntry = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * Whether `path` is the entry `source` or lies inside it, though the path need not exist yet: walks
 * up from the real path of the deepest part of it that does, comparing each folder by identity.
 */
async function isAtOrInside(path: string, source: Stats): Promise<boolean> {
  let real = await orNull(() => realpath(path));
  while (real === null && path !== dirname(path)) {
    path = dirname(path);
    real = await orNull(() => realpath(path));
  }
  for (let at = real ?? '/'; ; at = dirname(at)) {
    if (sameEntry(await lstat(at), source)) {
      return true;
    }
    if (at === dirname(at)) {
      return false;
    }
  }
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
 * Rejects a path whose last part is `.` or `..`: its folder is not the one `dirname` gives, so the
 * checks that compare folders would judge the wrong one. Paths go to the filesystem as written, so
 * a link followed by `..` means what the filesystem makes of it, as in every other method.
 */
function refuseDotEnd(...paths: string[]): void {
  for (const path of paths) {
    const last = path.replace(/\/+$/, '').split('/').at(-1);
    if (last === '.' || last === '..') {
      throw new Error(`EINVAL: ${path} ends in . or ..`);
    }
  }
}

/**
 * The path with its folder resolved by the filesystem and its last part kept, so a link followed
 * by `..` means what the filesystem makes of it. `fs.cp` normalizes the paths it is given as text,
 * so it is given these. Below the deepest folder that exists, the parts are kept as written, and a
 * `..` among them rejects: no folder on disk says where it leads.
 */
async function physical(path: string): Promise<string> {
  const rest = [basename(path)];
  let folder = dirname(path);
  let real = await orNull(() => realpath(folder));
  while (real === null && folder !== dirname(folder)) {
    rest.unshift(basename(folder));
    folder = dirname(folder);
    real = await orNull(() => realpath(folder));
  }
  if (rest.length > 1 && rest.includes('..')) {
    throw new Error(`EINVAL: ${path} has .. below a folder that does not exist`);
  }
  return join(real ?? folder, ...rest);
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
    physicalPath: physical,
    writeFile: writeAtomically,
    copy: async (from, to) => {
      refuseDotEnd(from, to);
      if (await isAtOrInside(to, await lstat(from))) {
        throw new Error(`EINVAL: ${to} is ${from} or lies inside it`);
      }
      const existing = await stat(to);
      if (existing !== null && !(existing.type === 'file' && (await stat(from))?.type === 'file')) {
        throw new Error(`EEXIST: ${to} already exists`);
      }
      await mkdir(dirname(to), { recursive: true });
      await cp(await physical(from), await physical(to), {
        recursive: true,
        verbatimSymlinks: true,
      });
    },
    move: async (from, to) => {
      refuseDotEnd(from, to);
      // A missing source rejects here, before the target is removed.
      const source = await lstat(from);
      const target = await orNull(() => lstat(to));
      if (target !== null && sameEntry(target, source)) {
        return;
      }
      // Within one folder, neither path can hold the other, so removing the target cannot remove
      // the source. A missing target folder rejects here too.
      const [fromFolder, toFolder] = await Promise.all([
        statFollowing(dirname(from)),
        statFollowing(dirname(to)),
      ]);
      if (!sameEntry(fromFolder, toFolder)) {
        throw new Error(`EINVAL: ${from} and ${to} are not in the same folder`);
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
