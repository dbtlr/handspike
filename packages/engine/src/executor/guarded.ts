import fs, { constants } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { sha256 } from '../capture/files.js';
import { codeOf, orNull, realText, utf8Name } from './disk.js';
import { destinationChanged } from './executor.js';
import type { Executor, ExpectedEntry, NewEntry } from './executor.js';
import { changeablePath, childPath, executorPath } from './path.js';

type Snapshot = { content: Uint8Array; mode: number } | { target: string };
type Prepared = { file: string } | { target: string };

/** Read the bytes and permissions from the same open file. Never follow a replacement link. */
async function snapshot(path: string, expected: NonNullable<ExpectedEntry>): Promise<Snapshot> {
  if ('targetHash' in expected) {
    const bytes = await fs.readlink(path, { encoding: 'buffer' });
    const target = utf8Name(bytes);
    if (target === null || sha256(bytes) !== expected.targetHash) {
      throw destinationChanged(path);
    }
    return { target };
  }
  const file = await fs.open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o7777) !== expected.mode) {
      throw destinationChanged(path);
    }
    const content = await file.readFile();
    if (sha256(content) !== expected.sha256) {
      throw destinationChanged(path);
    }
    return { content, mode: expected.mode };
  } finally {
    await file.close();
  }
}

/** Publish only at an empty name. On macOS a hard link to a link follows its target. */
async function publish(path: string, entry: Prepared | null) {
  if (entry === null) {
    // Removal took effect with displacement. A save since then wins the name.
    if (await orNull(() => fs.lstat(path))) {
      throw destinationChanged(path);
    }
    return;
  }
  if ('file' in entry) {
    await fs.link(entry.file, path);
  } else {
    await fs.symlink(entry.target, path);
  }
}

/** Keep staged files private until their contents and permissions are complete. */
async function staged(
  path: string,
  entry: Snapshot | NewEntry,
  use: (prepared: Prepared | null, dir: string) => Promise<void>,
) {
  const dir = await fs.mkdtemp(childPath(dirname(path), '.handspike-'));
  const file = childPath(dir, 'new');
  try {
    if (entry && 'content' in entry) {
      await fs.writeFile(file, entry.content, { mode: entry.mode });
      await fs.chmod(file, entry.mode);
      await use({ file }, dir);
    } else {
      await use(entry, dir);
    }
  } finally {
    // Never recursively clean this folder. It may hold the only copy of a concurrent save.
    if (entry && 'content' in entry) {
      await fs.unlink(file).catch(() => undefined);
    }
    await fs.rmdir(dir).catch(() => undefined);
  }
}

/** Restore only into a vacancy. Leave even an unreadable entry in place for recovery. */
async function recover(at: string, old: string, error: unknown): Promise<never> {
  const reason = codeOf(error) === 'ECHANGED' ? '' : `; ${String(error)}`;
  try {
    const info = await fs.lstat(old);
    if (info.isSymbolicLink()) {
      const bytes = await fs.readlink(old, { encoding: 'buffer' });
      const target = utf8Name(bytes);
      if (target === null) {
        throw new Error('link target is not UTF-8');
      }
      await publish(at, { target });
    } else if (info.isFile()) {
      await publish(at, { file: old });
    } else {
      throw new Error('cannot restore this kind of entry');
    }
    await fs.unlink(old);
  } catch (failure) {
    throw destinationChanged(at, `; recovery path: ${old}; ${String(failure)}${reason}`);
  }
  throw destinationChanged(at, `; restored the displaced entry${reason}`);
}

/** The parent may itself be reached through the entry we move. Keep the real folder throughout. */
export const guardedChange: Executor['guardedChange'] = async (path, expected, next, backup) => {
  const destination = changeablePath(path);
  const save = backup === undefined ? undefined : changeablePath(backup);
  const entry = next && 'target' in next ? { target: executorPath(next.target) } : next;
  if (expected === null) {
    if (entry === null) {
      return publish(destination, null);
    }
    await fs.mkdir(dirname(destination), { recursive: true });
  }
  const folder = await orNull(() => realText(dirname(destination)));
  if (folder === null) {
    throw destinationChanged(destination);
  }
  const at = childPath(folder, basename(destination));
  if (expected !== null) {
    // The snapshot is the backup. Never copy from a path that can change after verification.
    const original = await snapshot(at, expected).catch((error: unknown) => {
      if (codeOf(error) === 'ECHANGED') {
        throw error;
      }
      throw destinationChanged(at, `; ${String(error)}`);
    });
    if (save !== undefined) {
      await fs.mkdir(dirname(save), { recursive: true });
      await staged(save, original, async (prepared) => publish(save, prepared));
    }
  }
  await staged(at, entry, async (prepared, dir) => {
    if (expected === null) {
      try {
        await publish(at, prepared);
      } catch (error) {
        if (codeOf(error) === 'EEXIST') {
          throw destinationChanged(at);
        }
        throw error;
      }
      return;
    }
    const old = childPath(dir, 'original');
    if ((await orNull(() => fs.rename(at, old))) === null) {
      throw destinationChanged(at);
    }
    try {
      await snapshot(old, expected);
      await publish(at, prepared);
    } catch (error) {
      return recover(at, old, error);
    }
    await fs.unlink(old).catch((error: unknown) => {
      throw new Error(`Could not remove the displaced entry at ${old}: ${String(error)}`);
    });
  });
};
