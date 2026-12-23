import { dlopen, FFIType, read } from 'bun:ffi';
import { getSystemErrorName } from 'node:util';

import { flushPlatform } from './flush.js';

// The atomic exchange of two names, which Bun does not offer: macOS has `renamex_np` with
// `RENAME_SWAP`, and Linux has `renameat2` with `RENAME_EXCHANGE`.

/** `RENAME_SWAP` from macOS's `<sys/stdio.h>` and `RENAME_EXCHANGE` from Linux's `<linux/fs.h>`. */
const exchangeFlag = 2;

/** `AT_FDCWD` from Linux's `<fcntl.h>`. Every path here is absolute, so no folder is read from it. */
const workingFolder = -100;

// The number of `renameat2` on each architecture handspike builds for. It goes through `syscall`,
// because musl has a function for it only from version 1.2.6.
const renameat2 = process.arch === 'arm64' ? 276 : 316;

/** The answers of a file system, kernel or C library that has no exchange. */
const unsupported: ReadonlySet<string> = new Set(['ENOTSUP', 'EINVAL', 'ENOSYS']);

const text = (path: string) => Buffer.from(`${path}\0`);

/** Exchanges the names and gives 0, or `errno` when it fails. */
type Exchange = (one: string, other: string) => number;

function loadDarwin(): Exchange {
  const { symbols } = dlopen('/usr/lib/libSystem.B.dylib', {
    __error: { args: [], returns: FFIType.ptr },
    renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
  });
  return (one, other) =>
    symbols.renamex_np(text(one), text(other), exchangeFlag) === 0
      ? 0
      : read.i32(symbols.__error()!, 0);
}

function loadLinux(): Exchange {
  // musl answers to this name too: it takes any `libc.` name for itself.
  const { symbols } = dlopen('libc.so.6', {
    __errno_location: { args: [], returns: FFIType.ptr },
    syscall: {
      args: [FFIType.i64, FFIType.i32, FFIType.cstring, FFIType.i32, FFIType.cstring, FFIType.u32],
      returns: FFIType.i64,
    },
  });
  return (one, other) =>
    Number(
      symbols.syscall(
        renameat2,
        workingFolder,
        text(one),
        workingFolder,
        text(other),
        exchangeFlag,
      ),
    ) === 0
      ? 0
      : read.i32(symbols.__errno_location()!, 0);
}

let loaded: Exchange | undefined;

/** Planning again cannot help where there is no exchange, so the message says what is missing. */
export function exchangeError(code: string, staged: string, path: string, cause?: unknown): Error {
  const message = unsupported.has(code)
    ? `${code}: the volume of ${path} cannot replace it safely, because the volume or the system cannot exchange two names in one step. It was not changed`
    : `${code}: could not exchange ${staged} and ${path}`;
  return Object.assign(new Error(message, { cause }), { code });
}

/** An object, as `fs` is, so that a test can act at the moment of the exchange. */
export const names = {
  /**
   * Exchanges the entries at `staged` and `path`, two absolute paths on one volume, in one step: a
   * reader of `path` finds the one or the other, and never nothing. Follows no final link. Throws
   * `exchangeError`, having changed nothing.
   */
  exchange: (staged: string, path: string): void => {
    let code: string;
    let cause: unknown;
    try {
      loaded ??= flushPlatform === 'darwin' ? loadDarwin() : loadLinux();
      const errno = loaded(staged, path);
      if (errno === 0) {
        return;
      }
      code = getSystemErrorName(-errno);
    } catch (error) {
      code = 'ENOSYS';
      cause = error;
    }
    throw exchangeError(code, staged, path, cause);
  },
};
