import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

import { syncDescriptor, syncFolder, temporarySuffix } from '@handspike/service/durable.js';

import { errorCode } from '../state/file-system.js';

/** The mode a placed binary takes when no binary is there to keep the mode of. */
export const placedModeDefault = 0o755;

/**
 * Puts the file at `source` in place at `target`, atomically, so a crash or a power loss leaves the
 * old binary or the new one there, never half of one (ADR-0041):
 *
 * 1. Removes the temporary files an earlier placement of `target` left, `<name>.tmp-<random>`.
 * 2. Copies `source` to a new temporary file beside `target`, `<name>.tmp-<random>`, on the same
 *    file system, so the rename below is atomic. The copy never opens a file already there.
 * 3. Gives it the mode of the file at `target`, or `placedModeDefault` when there is none.
 * 4. Flushes it with `syncDescriptor`, renames it over `target`, and flushes the folder with
 *    `syncFolder`, so the rename itself survives.
 *
 * A failure before the rename removes the temporary file and leaves `target` as it was.
 */
export async function placeFile(
  source: string,
  target: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const folder = dirname(target);
  const prefix = `${basename(target)}${temporarySuffix}`;
  for (const name of await readdir(folder)) {
    if (name.startsWith(prefix)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- a crash leaves at most a few.
      await rm(join(folder, name), { force: true });
    }
  }
  const mode = await modeOf(target);
  const temporary = `${target}${temporarySuffix}${randomBytes(8).toString('hex')}`;
  try {
    await copyFile(source, temporary, constants.COPYFILE_EXCL);
    await chmod(temporary, mode);
    const handle = await open(temporary, 'r');
    try {
      syncDescriptor(handle.fd, platform);
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  syncFolder(folder, platform);
}

// The permission bits of the file at `path`, or `placedModeDefault` when nothing is there.
async function modeOf(path: string): Promise<number> {
  try {
    return (await stat(path)).mode & 0o7777;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return placedModeDefault;
    }
    throw error;
  }
}
