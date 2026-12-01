// Writes that survive a power loss, for every file and folder the Agent keeps in its state folder:
// the credential store, the update record, and the folders the state-shift log moves through.
//
// On macOS `fsync` hands the data to the drive but does not make the drive flush its cache, so a
// power loss can still tear a file that `fsync` returned for (fsync(2) on macOS). Only
// `fcntl(fd, F_FULLFSYNC)` asks the drive to write its cache to the media. SQLite does the same for
// the log through `PRAGMA fullfsync` and `checkpoint_fullfsync`; these helpers apply that rule to
// the files SQLite does not write. Bun has no `F_FULLFSYNC`, so on darwin the helpers call `fcntl`
// from `libSystem` through `bun:ffi`. On every other platform they call `fsync`.

/** `F_FULLFSYNC` from macOS's `<sys/fcntl.h>`. */
export const fullFsyncCommand = 51;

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
export function syncDescriptor(_fd: number, _platform: NodeJS.Platform): void {
  throw new Error('not implemented');
}

/** Opens the folder at `path` read-only, flushes it with `syncDescriptor`, and closes it. */
export function syncFolder(_path: string, _platform: NodeJS.Platform): void {
  throw new Error('not implemented');
}

/**
 * Writes `text` to `path` whole, so a power loss leaves the old file or the new one, never half of
 * one:
 *
 * 1. Opens a new temporary file beside it, `<name>.tmp-<random>`, with `O_CREAT | O_EXCL` and mode
 *    0600, so it never opens a file or link already there.
 * 2. Writes the text, flushes the file with `syncDescriptor`, and closes it.
 * 3. Renames it over `path`.
 * 4. Flushes the folder with `syncFolder`, so the rename itself survives.
 *
 * The writes are synchronous, so two writes in one process never interleave; the state folder's
 * lock keeps every other process out. `removeLeftovers` removes a temporary file a crash left.
 */
export function writeFileDurably(_path: string, _text: string, _platform: NodeJS.Platform): void {
  throw new Error('not implemented');
}
