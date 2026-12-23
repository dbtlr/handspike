import { dlopen, FFIType, read } from 'bun:ffi';
import { closeSync, constants, fsyncSync, openSync } from 'node:fs';

// Flushes that survive a power loss, for the files the executor replaces and for the state the Hub
// and the Agent write through `@handspike/service/durable.js`.
//
// On macOS `fsync` hands the data to the drive but does not make the drive flush its cache, so a
// power loss can still tear a file that `fsync` returned for (fsync(2) on macOS). Only
// `fcntl(fd, F_FULLFSYNC)` asks the drive to write its cache to the media. SQLite does the same for
// the log through `PRAGMA fullfsync` and `checkpoint_fullfsync`; these helpers apply that rule to
// the files SQLite does not write. Bun has no `F_FULLFSYNC`, so on darwin the helpers call `fcntl`
// from `libSystem` through `bun:ffi`. On every other platform they call `fsync`.

/**
 * The platform the executor's flushes are for: the machine this process runs on, never one that a
 * test's host states, because on darwin a flush calls into `libSystem`.
 */
export const flushPlatform: NodeJS.Platform = process.platform;

/** `F_FULLFSYNC` from macOS's `<sys/fcntl.h>`. */
export const fullFsyncCommand = 51;

// `ENOTSUP` and `EINVAL` from macOS's `<sys/errno.h>`: the answers of a file system that does not
// support `F_FULLFSYNC`.
const unsupportedErrnos: ReadonlySet<number> = new Set([45, 22]);

// Calls `fcntl(fd, F_FULLFSYNC)` from `libSystem` and gives 0, or `errno` when it fails. Loaded on
// the first full flush, so no other platform opens `libSystem`. `fcntl` is variadic, and
// `F_FULLFSYNC` takes no third argument, so a two-argument signature calls it correctly.
let fullFsync: ((fd: number) => number) | undefined;

function loadFullFsync(): (fd: number) => number {
  if (fullFsync === undefined) {
    const libSystem = dlopen('/usr/lib/libSystem.B.dylib', {
      __error: { args: [], returns: FFIType.ptr },
      fcntl: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    fullFsync = (fd) => {
      if (libSystem.symbols.fcntl(fd, fullFsyncCommand) === 0) {
        return 0;
      }
      const location = libSystem.symbols.__error();
      return location === null ? -1 : read.i32(location, 0);
    };
  }
  return fullFsync;
}

/**
 * The darwin rule of `syncDescriptor`, given the full flush, which answers 0 or `errno`, and the
 * `fsync` to fall back to: falls back on `ENOTSUP` or `EINVAL`, and throws on any other failure.
 */
export function syncFullyWith(
  fd: number,
  flushFully: (fd: number) => number,
  fsync: (fd: number) => void,
): void {
  const errno = flushFully(fd);
  if (errno === 0) {
    return;
  }
  if (unsupportedErrnos.has(errno)) {
    fsync(fd);
    return;
  }
  throw Object.assign(new Error(`fcntl(F_FULLFSYNC) failed with errno ${errno}.`), { errno });
}

/**
 * Flushes the open file or folder `fd` to the media. On darwin it calls `fcntl(fd, F_FULLFSYNC)`,
 * and falls back to `fsync` when that fails with `ENOTSUP` or `EINVAL`, the answers of a file system
 * that does not support it; any other failure throws. SQLite's `full_fsync` falls back to `fsync` on
 * any failure; this is stricter, so a full flush that fails on a volume that supports it is an
 * error, not a silent weaker flush. Elsewhere it calls `fsync`. Throws when the last call fails.
 *
 * On a file system without `F_FULLFSYNC`, a write is only as durable as `fsync` makes it, as
 * SQLite's are there.
 */
export function syncDescriptor(fd: number, platform: NodeJS.Platform): void {
  if (platform === 'darwin') {
    syncFullyWith(fd, loadFullFsync(), fsyncSync);
    return;
  }
  fsyncSync(fd);
}

/** Opens the folder at `path` read-only, flushes it with `syncDescriptor`, and closes it. */
export function syncFolder(path: string, platform: NodeJS.Platform): void {
  const fd = openSync(path, constants.O_RDONLY);
  try {
    syncDescriptor(fd, platform);
  } finally {
    closeSync(fd);
  }
}
