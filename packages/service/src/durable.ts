import { randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

import { syncDescriptor, syncFolder } from '@handspike/engine/executor/flush.js';

// Writes and removals that survive a power loss. The Agent uses them for every file and folder it
// keeps in its state folder: the credential store, the update record, the capture scope and
// check-in interval the Hub last gave, and the folders the state-shift log moves through. The Hub
// uses them for its store key file and its trust file.
//
// The flushes themselves, and why macOS needs more than `fsync`, are in the engine's `flush.ts`: its
// executor flushes the files it replaces the same way, and the engine imports nothing from here.
export {
  fullFsyncCommand,
  syncDescriptor,
  syncFolder,
  syncFullyWith,
} from '@handspike/engine/executor/flush.js';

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
 * The writes are synchronous, so two writes in one process never interleave. The caller keeps every
 * other process out: the Agent by its state folder's lock, the Hub by its database's write lock.
 * A crash can leave the temporary file. The Agent removes the ones in its state folder when it
 * starts; the Hub leaves one beside its database, where it is never read.
 */
export function writeFileDurably(path: string, text: string, platform: NodeJS.Platform): void {
  const temporary = `${path}${temporarySuffix}${randomBytes(8).toString('hex')}`;
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    try {
      const bytes = Buffer.from(text, 'utf8');
      let written = 0;
      while (written < bytes.length) {
        written += writeSync(fd, bytes, written);
      }
      syncDescriptor(fd, platform);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  syncFolder(dirname(path), platform);
}

/**
 * Removes the file at `path`, a link itself and never what it points to, and flushes the folder
 * with `syncFolder`, so the removal survives a power loss. A file not there is already removed.
 * Throws when the removal fails, as for a folder at `path`.
 */
export function removeFileDurably(path: string, platform: NodeJS.Platform): void {
  rmSync(path, { force: true });
  syncFolder(dirname(path), platform);
}

/** What `writeFileDurably` puts between a file's name and the random part of its temporary file. */
export const temporarySuffix = '.tmp-';
