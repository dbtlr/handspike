import { randomBytes } from 'node:crypto';
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Host as LoomHost } from '@loomcli/core';

import { commandEnv } from '../capture/env.js';
import type { Executor, FileInfo } from './executor.js';

const isAbsent = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/** Runs `read`, turning "nothing is there" into null and rethrowing every other error. */
async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (isAbsent(error)) {
      return null;
    }
    throw error;
  }
}

async function stat(path: string): Promise<FileInfo | null> {
  const info = await orNull(() => lstat(path));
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

async function writeAtomically(
  path: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.handspike-${randomBytes(4).toString('hex')}`;
  await writeFile(temporary, content, { mode });
  await chmod(temporary, mode);
  await rename(temporary, path);
}

/** The file methods over node:fs; `run` starts programs, which differs by where the executor runs. */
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
      const names = await orNull(() => readdir(path));
      return names === null ? null : names.toSorted();
    },
    writeFile: writeAtomically,
    copy: async (from, to) => {
      await mkdir(dirname(to), { recursive: true });
      await cp(from, to, { recursive: true, verbatimSymlinks: true });
    },
    move: async (from, to) => {
      await rm(to, { recursive: true, force: true });
      await rename(from, to);
    },
    remove: (path) => rm(path, { recursive: true, force: true }),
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
