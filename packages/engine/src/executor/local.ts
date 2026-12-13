import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import {
  chmod,
  constants,
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat as statFollowing,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import type { Host as LoomHost } from '@loomcli/core';

import { commandEnv } from './env.js';
import type { Executor, FileInfo, ReadOptions } from './executor.js';
import { changeablePath, childPath, executorPath } from './path.js';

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
  const at = executorPath(path);
  const info = await orNull(() => (options?.follow === true ? statFollowing(at) : lstat(at)));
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
    size: info.size,
    linkTarget: type === 'symlink' ? await readlink(at) : null,
  };
}

/**
 * The file's bytes. Opened without blocking, so a FIFO is found to be no file before anything
 * waits for a writer, and judged by what was opened, so nothing can swap the entry in between.
 */
async function readFileOnly(path: string, options?: ReadOptions): Promise<Uint8Array | null> {
  const at = executorPath(path);
  const handle = await orNull(() => open(at, constants.O_RDONLY | constants.O_NONBLOCK));
  if (handle === null) {
    return null;
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error(`EINVAL: ${JSON.stringify(path)} is not a file`);
    }
    const maxBytes = options?.maxBytes;
    return maxBytes === undefined
      ? new Uint8Array(await handle.readFile())
      : await readBounded(handle, maxBytes, path);
  } finally {
    await handle.close();
  }
}

/** Reads to the end of the file, rejecting `EFBIG` as soon as it holds more than `maxBytes`. */
async function readBounded(
  handle: FileHandle,
  maxBytes: number,
  path: string,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    // One byte past the bound is enough to know the file is too long.
    const chunk = Buffer.alloc(Math.min(65_536, maxBytes + 1 - total));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead === 0) {
      return new Uint8Array(Buffer.concat(chunks, total));
    }
    chunks.push(chunk.subarray(0, bytesRead));
    total += bytesRead;
    if (total > maxBytes) {
      throw Object.assign(
        new Error(`EFBIG: ${JSON.stringify(path)} is longer than ${maxBytes} bytes`),
        { code: 'EFBIG' },
      );
    }
  }
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The name as a string, or null when its bytes are not valid UTF-8 and so no string holds it. */
function utf8Name(bytes: Buffer): string | null {
  try {
    const name = strictUtf8.decode(bytes);
    return Buffer.from(name, 'utf8').equals(bytes) ? name : null;
  } catch {
    return null;
  }
}

async function list(path: string): Promise<string[] | null> {
  const at = executorPath(path);
  let entries: Buffer[];
  try {
    entries = await readdir(at, { encoding: 'buffer' });
  } catch (error) {
    // A file at the path itself is an error; one on the way to it means nothing is there.
    if (
      codeOf(error) === 'ENOENT' ||
      (codeOf(error) === 'ENOTDIR' && (await stat(at, { follow: true })) === null)
    ) {
      return null;
    }
    throw error;
  }
  const names: string[] = [];
  for (const entry of entries) {
    const name = utf8Name(entry);
    if (name === null) {
      throw new Error(`EINVAL: ${JSON.stringify(path)} holds a name that is not valid UTF-8`);
    }
    names.push(name);
  }
  return names.toSorted();
}

/**
 * The real path of `path`. One that is not valid UTF-8 rejects: a string made from it would have
 * the replacement character where the bytes were, and could name another entry.
 */
async function realText(path: string): Promise<string> {
  const text = utf8Name(await realpath(path, { encoding: 'buffer' }));
  if (text === null) {
    throw new Error(`EINVAL: the real path of ${JSON.stringify(path)} is not valid UTF-8`);
  }
  return text;
}

/** The real path of `path`, or null when it does not exist or leads to nothing. */
async function realOrNull(path: string): Promise<string | null> {
  return orNull(() => realText(path));
}

/**
 * `Executor.physicalPath`. Only `fs.promises.realpath` is used: on Node.js the synchronous
 * `realpathSync` keeps the given spelling, not the stored one.
 */
async function physicalPath(path: string, options?: { follow?: boolean }): Promise<string> {
  const at = executorPath(path);
  if (at === '/') {
    return '/';
  }
  // The deepest folder on the way that exists, resolved; the parts below it are kept as written.
  const rest = [basename(at)];
  let folder = dirname(at);
  let real = await realOrNull(folder);
  while (real === null) {
    rest.unshift(basename(folder));
    folder = dirname(folder);
    real = await realOrNull(folder);
  }
  const named = childPath(real, rest.join('/'));
  if (rest.length > 1) {
    return named;
  }
  const last = await orNull(() => lstat(named));
  if (last === null) {
    return named;
  }
  if (last.isSymbolicLink() && options?.follow !== true) {
    return named;
  }
  // A real path cannot be had for some entries, such as a socket: the name is then kept as given.
  const resolved = await realText(named).catch(() => null);
  if (resolved === null || resolved === named) {
    return named;
  }
  if (last.isSymbolicLink()) {
    return resolved;
  }
  // The folder's names tell another spelling from another hard link; where they cannot be read,
  // the name is kept as given.
  const listed = await readdir(real).catch(() => null);
  return listed === null
    ? named
    : childPath(real, storedName(basename(named), real, resolved, listed));
}

/**
 * The spelling of a last part that exists and is not a link, `given` in `folder`: the name its
 * real path gives it, when that is another spelling of the same entry. A real path in another
 * folder, or one whose name `folder` lists beside the given one, names another hard link to the
 * file, and the given name is kept.
 */
export function storedName(
  given: string,
  folder: string,
  resolved: string,
  listed: readonly string[],
): string {
  return dirname(resolved) !== folder || listed.includes(given) ? given : basename(resolved);
}

const sameEntry = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino;

/**
 * Whether `path` is the entry `source` or lies inside it, though the path need not exist yet: walks
 * up from the real path of the deepest part of it that does, comparing each folder by identity.
 */
async function isAtOrInside(path: string, source: Stats): Promise<boolean> {
  let real = await orNull(() => realText(path));
  while (real === null && path !== dirname(path)) {
    path = dirname(path);
    real = await orNull(() => realText(path));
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

/**
 * A name for a temporary entry beside `path`. Its length does not depend on the target's name, so
 * a target whose name is near the limit still has room for one.
 */
const besideTemporary = (path: string): string =>
  childPath(dirname(path), `.handspike-${randomBytes(8).toString('hex')}`);

/**
 * Runs `make` on a temporary path beside `path`, then renames it into place. A failure removes the
 * temporary entry and rejects with its own error, even when that removal fails too.
 */
async function replaceVia(path: string, make: (temporary: string) => Promise<void>): Promise<void> {
  const temporary = besideTemporary(path);
  try {
    await make(temporary);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAtomically(
  path: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  const at = changeablePath(path);
  await mkdir(dirname(at), { recursive: true });
  await replaceVia(at, async (temporary) => {
    await writeFile(temporary, content, { mode });
    await chmod(temporary, mode);
  });
}

async function copy(fromPath: string, toPath: string): Promise<void> {
  const from = changeablePath(fromPath);
  const to = changeablePath(toPath);
  if (await isAtOrInside(to, await lstat(from))) {
    throw new Error(
      `EINVAL: ${JSON.stringify(toPath)} is ${JSON.stringify(fromPath)} or lies inside it`,
    );
  }
  const existing = await stat(to);
  const source = await stat(from);
  if (existing !== null && !(existing.type === 'file' && source?.type === 'file')) {
    throw new Error(`EEXIST: ${JSON.stringify(toPath)} already exists`);
  }
  await mkdir(dirname(to), { recursive: true });
  const options = { recursive: true, verbatimSymlinks: true };
  if (existing === null) {
    await cp(from, to, options);
    return;
  }
  // A file is replaced by renaming a copy over it, so another hard link to it keeps its content.
  await replaceVia(to, (temporary) => cp(from, temporary, options));
}

async function move(fromPath: string, toPath: string): Promise<void> {
  const from = changeablePath(fromPath);
  const to = changeablePath(toPath);
  // Each folder is resolved once, and everything after acts on names in that real path. Either
  // path as given can run through the target, as through a link inside it or a link that is it,
  // which removing the target would break, and a link on the way can change after it is checked.
  // A missing target folder rejects here.
  const [folder, toFolder] = await Promise.all([realText(dirname(from)), realText(dirname(to))]);
  // Both paths must reach one folder by one real path. One folder with two, as through two
  // mounts, is two folders here: whichever real path the move then acted through, the other
  // could show something else at the target.
  if (folder !== toFolder) {
    throw new Error(
      `EINVAL: ${JSON.stringify(fromPath)} and ${JSON.stringify(toPath)} are not in the same folder`,
    );
  }
  const realFrom = childPath(folder, basename(from));
  const realTo = childPath(folder, basename(to));
  // A missing source rejects here, before the target is removed, and so does a real path the
  // filesystem will not take, such as one over its length limit.
  const source = await lstat(realFrom);
  const target = await orNull(() => lstat(realTo));
  if (target !== null && sameEntry(target, source)) {
    return;
  }
  await rm(realTo, { recursive: true, force: true });
  await rename(realFrom, realTo);
}

async function remove(path: string): Promise<void> {
  const at = changeablePath(path);
  // Named by its folder's real path: the path as given can run through the entry it names, by a
  // link inside it, and removing that link partway would leave the rest behind.
  const folder = await orNull(() => realText(dirname(at)));
  if (folder !== null) {
    await orNull(() => rm(childPath(folder, basename(at)), { recursive: true, force: true }));
  }
}

/**
 * `run` with its paths put through the rule: the working folder, and a program given as a path.
 * A bare program name is looked up on `PATH`, and the arguments are never paths to the executor.
 */
function checkedRun(run: Executor['run']): Executor['run'] {
  return async (program, args, options) => {
    const checkedProgram = program.includes('/') ? executorPath(program) : program;
    if (options?.cwd === undefined) {
      return run(checkedProgram, args, options);
    }
    return run(checkedProgram, args, { ...options, cwd: executorPath(options.cwd) });
  };
}

/**
 * The file methods over node:fs; `run` starts programs, which differs by where the executor runs.
 * The home goes through the path rule, so an empty or relative home throws here.
 */
export function createLocalExecutor(home: string, run: Executor['run']): Executor {
  return {
    home: executorPath(home),
    run: checkedRun(run),
    readFile: readFileOnly,
    stat,
    list,
    physicalPath,
    writeFile: writeAtomically,
    async writeLink(path, target) {
      const at = changeablePath(path);
      const to = executorPath(target);
      await mkdir(dirname(at), { recursive: true });
      await replaceVia(at, (temporary) => symlink(to, temporary));
    },
    async unlink(path) {
      await unlink(changeablePath(path));
    },
    copy,
    move,
    remove,
  };
}

/** The executor for this machine: file changes through node:fs, programs through Loom's spawn. */
export function localExecutor(loom: LoomHost, signal: AbortSignal): Executor {
  const executor = createLocalExecutor(loom.home, async (program, args, options) => {
    let exit;
    try {
      const env = commandEnv(loom.env, executor.home, options?.env);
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
  return executor;
}
