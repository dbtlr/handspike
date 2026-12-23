import fs, { constants } from 'node:fs/promises';
import { basename, dirname } from 'node:path';

import { sha256 } from '../capture/files.js';
import { codeOf, orNull, realText, sameEntry, utf8Name } from './disk.js';
import { names } from './exchange.js';
import { destinationChanged } from './executor.js';
import type { Executor, ExpectedEntry, NewEntry } from './executor.js';
import { flushPlatform, syncDescriptor, syncFolder } from './flush.js';
import { changeablePath, childPath, executorPath } from './path.js';

type Entry = NonNullable<NewEntry>;
type Identity = NonNullable<ExpectedEntry>;

/** Create the folders above `path`, flushing the folder that names each new one. */
async function makeParents(path: string) {
  const parent = dirname(path);
  const first = await fs.mkdir(parent, { recursive: true });
  if (first === undefined) {
    return;
  }
  for (let at = parent; at.length >= first.length; at = dirname(at)) {
    syncFolder(dirname(at), flushPlatform);
  }
}

/** Read the bytes and permissions from the same open file. Never follow a replacement link. */
async function snapshot(path: string, expected: Identity): Promise<Entry> {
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

/** Whether `path` verifiably holds the entry. One that cannot be read does not. */
async function holds(path: string, entry: Identity): Promise<boolean> {
  try {
    await snapshot(path, entry);
    return true;
  } catch {
    return false;
  }
}

const identityOf = (entry: Entry): Identity =>
  'target' in entry
    ? { targetHash: sha256(entry.target) }
    : { sha256: sha256(entry.content), mode: entry.mode };

const exists = async (path: string) => (await orNull(() => fs.lstat(path))) !== null;

/** Publish only at an empty name. On macOS a hard link to a link follows its target. */
async function publish(path: string, entry: { file: string } | { target: string }) {
  if ('file' in entry) {
    await fs.link(entry.file, path);
  } else {
    await fs.symlink(entry.target, path);
  }
  // Only once the new name is on the media may another name of the entry go.
  syncFolder(dirname(path), flushPlatform);
}

// A change works in a folder beside its path. The folder's name says which path it serves, so that
// after a crash the next change at that path, and no other, finds what is in it:
//
// - `new`: the entry to publish. A replacement exchanges it with the entry at the path, so from
//   then on `new` can be the only copy of a person's save.
// - `record`: what a replacement expects at the path and what it publishes. It is on the media
//   before the exchange, so without a whole record nothing was exchanged.
// - `original`: the entry a removal moved aside.
// - `displaced`: an entry that a failed change kept and named. It stops no later change.
const stagingPrefix = (path: string) => `.handspike-${sha256(basename(path)).slice(0, 16)}-`;
const makeStaging = (path: string) => fs.mkdtemp(childPath(dirname(path), stagingPrefix(path)));
const originalIn = (dir: string) => childPath(dir, 'original');
const newIn = (dir: string) => childPath(dir, 'new');
const recordIn = (dir: string) => childPath(dir, 'record');

/** Write a private file whole, with its permissions, and flush it. */
async function writeFlushed(path: string, content: string | Uint8Array, mode: number) {
  const handle = await fs.open(path, 'wx', mode);
  try {
    await handle.writeFile(content);
    await handle.chmod(mode);
    syncDescriptor(handle.fd, flushPlatform);
  } finally {
    await handle.close();
  }
}

/**
 * Remove a staging folder whose `new` was never exchanged, or was verified after. Never clean the
 * folder recursively: it may hold the only copy of a concurrent save.
 */
async function clean(dir: string) {
  await fs.unlink(newIn(dir)).catch(() => undefined);
  await fs.unlink(recordIn(dir)).catch(() => undefined);
  await fs.rmdir(dir).catch(() => undefined);
}

/** Install an entry at an empty name. */
async function create(at: string, entry: Entry) {
  if ('target' in entry) {
    return publish(at, entry);
  }
  const dir = await makeStaging(at);
  try {
    await writeFlushed(newIn(dir), entry.content, entry.mode);
    await publish(at, { file: newIn(dir) });
  } finally {
    await clean(dir);
  }
}

/** Exchange the new entry with the one at the path, and delete that one once it is verified. */
async function replace(at: string, expected: Identity, entry: Entry) {
  const dir = await makeStaging(at);
  const held = newIn(dir);
  const next = identityOf(entry);
  try {
    if ('target' in entry) {
      await fs.symlink(entry.target, held);
    } else {
      await writeFlushed(held, entry.content, entry.mode);
    }
    await writeFlushed(recordIn(dir), JSON.stringify({ expected, next }), 0o600);
    syncFolder(dir, flushPlatform);
    names.exchange(held, at);
  } catch (error) {
    // Nothing was exchanged, so the folder holds only what was staged.
    await clean(dir);
    throw codeOf(error) === 'ENOENT' ? destinationChanged(at) : error;
  }
  try {
    syncFolder(dirname(at), flushPlatform);
    syncFolder(dir, flushPlatform);
    // Last, so that it also finds a write through a descriptor opened before the exchange.
    await snapshot(held, expected);
  } catch (error) {
    return takeBack(at, dir, next, error);
  }
  await removeDisplaced(held);
  await clean(dir);
}

/**
 * Exchange back, since the displaced entry is not the expected one. What comes out must be the
 * entry this change published. Anything else is a newer save, which goes back to the path, and the
 * displaced entry is kept and named.
 */
async function takeBack(at: string, dir: string, next: Identity, error: unknown): Promise<never> {
  const held = newIn(dir);
  let outcome = `recovery path: ${held}`;
  try {
    names.exchange(held, at);
    if (await holds(held, next)) {
      outcome = 'restored the displaced entry';
      syncFolder(dirname(at), flushPlatform);
      await clean(dir);
    } else {
      names.exchange(held, at);
      outcome = `recovery path: ${await setAside(held)}; something newer is at the path`;
    }
  } catch (failure) {
    outcome += `; ${String(failure)}`;
  }
  throw destinationChanged(at, `; ${outcome}${reasonOf(error)}`);
}

/** Move the expected entry aside, and delete it once it is verified. */
async function removeEntry(at: string, expected: Identity) {
  const dir = await makeStaging(at);
  const old = originalIn(dir);
  try {
    if ((await orNull(() => fs.rename(at, old))) === null) {
      throw destinationChanged(at);
    }
    try {
      await snapshot(old, expected);
      // A save since the move wins the name.
      if (await exists(at)) {
        throw destinationChanged(at);
      }
    } catch (error) {
      return await recover(at, old, error);
    }
    await removeDisplaced(old);
  } finally {
    await clean(dir);
  }
  // Without this, a power loss could bring back the original, and the next change would restore it.
  syncFolder(dirname(at), flushPlatform);
}

async function removeDisplaced(old: string) {
  try {
    await fs.unlink(old);
  } catch (error) {
    throw new Error(`Could not remove the displaced entry at ${old}: ${String(error)}`, {
      cause: error,
    });
  }
}

const reasonOf = (error: unknown) => (codeOf(error) === 'ECHANGED' ? '' : `; ${String(error)}`);

/**
 * With a newer save at the path, one report settles the matter: under another name, the entry
 * displaced before it stops no later change. Where that fails it stays, and later changes name it.
 */
async function setAside(old: string): Promise<string> {
  const displaced = childPath(dirname(old), 'displaced');
  try {
    await fs.rename(old, displaced);
  } catch {
    return old;
  }
  await clean(dirname(old));
  return displaced;
}

/** Put a displaced entry back into a vacancy. Any failure leaves it where it is. */
async function restore(at: string, old: string) {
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
}

/** Restore only into a vacancy. Leave even an unreadable entry in place for recovery. */
async function recover(at: string, old: string, error: unknown): Promise<never> {
  try {
    await restore(at, old);
  } catch (failure) {
    // With the path empty, a later change must still find the entry.
    const kept = codeOf(failure) === 'EEXIST' ? await setAside(old) : old;
    throw destinationChanged(at, `; recovery path: ${kept}; ${String(failure)}${reasonOf(error)}`);
  }
  throw destinationChanged(at, `; restored the displaced entry${reasonOf(error)}`);
}

/** Whether a crash cut short putting `old` back, so that `path` already holds it. */
async function isBack(path: string, old: string): Promise<boolean> {
  const [here, there] = await Promise.all(
    [path, old].map((entry) => orNull(() => fs.lstat(entry))),
  );
  if (!here || !there) {
    return false;
  }
  if (here.isSymbolicLink() && there.isSymbolicLink()) {
    const [target, otherTarget] = await Promise.all(
      [path, old].map((entry) => fs.readlink(entry, { encoding: 'buffer' })),
    );
    return target!.equals(otherTarget!);
  }
  return sameEntry(here, there);
}

/** Whether `new` in the folder can be deleted: it was never exchanged, or its record knows it. */
async function isDisposable(dir: string): Promise<boolean> {
  const text = await orNull(() => fs.readFile(recordIn(dir), 'utf8'));
  let record: { expected: Identity; next: Identity };
  try {
    record = JSON.parse(text ?? '');
  } catch {
    // No record, or one cut short: the exchange waits for the whole of it.
    return true;
  }
  const held = newIn(dir);
  return (await holds(held, record.expected)) || holds(held, record.next);
}

/** The entry that a change cut short left in the folder and that is not known to be disposable. */
async function leftIn(dir: string, at: string): Promise<string | null> {
  const old = originalIn(dir);
  if (await exists(old)) {
    if (!(await isBack(at, old))) {
      return old;
    }
    await fs.unlink(old).catch(() => undefined);
  }
  return (await exists(newIn(dir))) && !(await isDisposable(dir)) ? newIn(dir) : null;
}

/**
 * Finish or take back what a crash cut short at `path`, and say whether that put an entry back.
 *
 * - A replacement left the old or the new entry at the path. The other is deleted when it is one of
 *   the two that the record names. Any other is a save, and the path keeps what it holds.
 * - A removal left the path empty and the original aside: it goes back, whatever it holds. It can be
 *   a save newer than the backup, so nothing compares the two.
 * - Whatever cannot be deleted or put back rejects with ECHANGED, which names each such entry.
 */
export async function settleInterruptedChange(path: string): Promise<boolean> {
  const given = changeablePath(path);
  const folder = await orNull(() => realText(dirname(given)));
  if (folder === null) {
    return false;
  }
  const at = childPath(folder, basename(given));
  const left: string[] = [];
  for (const name of await fs.readdir(folder)) {
    if (!name.startsWith(stagingPrefix(at))) {
      continue;
    }
    const dir = childPath(folder, name);
    const entry = await leftIn(dir, at);
    if (entry === null) {
      await clean(dir);
    } else {
      left.push(entry);
    }
  }
  const [entry] = left;
  if (entry === undefined) {
    return false;
  }
  const refuse = (reason: string) =>
    destinationChanged(
      at,
      `; an interrupted change left an entry that was there at ${left.join(' and ')}, and ${reason}. Keep the version you want at ${at}, move or delete what was left, then plan again`,
    );
  if (left.length > 1) {
    throw refuse('only you can tell which one belongs there');
  }
  if (await exists(at)) {
    throw refuse('something else is there now');
  }
  if (basename(entry) !== 'original') {
    throw refuse('it is not the version that the change was planned for');
  }
  try {
    await restore(at, entry);
  } catch (error) {
    throw refuse(`it could not be put back: ${String(error)}`);
  }
  await clean(dirname(entry));
  return true;
}

/**
 * What a removal cut short moved aside from `path`, or null. A reader that acts on a missing file
 * looks here first, because the next change at the path would put this entry back.
 */
export async function removedAside(executor: Executor, path: string): Promise<string | null> {
  const folder = dirname(path);
  for (const name of (await executor.list(folder)) ?? []) {
    if (name.startsWith(stagingPrefix(path))) {
      const old = originalIn(childPath(folder, name));
      if (await executor.stat(old)) {
        return old;
      }
    }
  }
  return null;
}

/** The parent may itself be reached through the entry we move. Keep the real folder throughout. */
export const guardedChange: Executor['guardedChange'] = async (path, expected, next, backup) => {
  const destination = changeablePath(path);
  const save = backup === undefined ? undefined : changeablePath(backup);
  const entry = next && 'target' in next ? { target: executorPath(next.target) } : next;
  if (expected === null && entry !== null) {
    await makeParents(destination);
  }
  const folder = await orNull(() => realText(dirname(destination)));
  if (folder === null) {
    if (expected === null) {
      return;
    }
    throw destinationChanged(destination);
  }
  const at = childPath(folder, basename(destination));
  if ((await settleInterruptedChange(at)) && expected === null) {
    throw destinationChanged(at, '; put back the entry that an interrupted change had moved aside');
  }
  if (expected === null) {
    if (entry === null) {
      if (await exists(at)) {
        throw destinationChanged(at);
      }
      return;
    }
    try {
      return await create(at, entry);
    } catch (error) {
      throw codeOf(error) === 'EEXIST' ? destinationChanged(at) : error;
    }
  }
  // The snapshot is the backup. Never copy from a path that can change after verification.
  const original = await snapshot(at, expected).catch((error: unknown) => {
    throw codeOf(error) === 'ECHANGED' ? error : destinationChanged(at, `; ${String(error)}`);
  });
  if (save !== undefined) {
    await makeParents(save);
    await create(save, original);
  }
  await (entry === null ? removeEntry(at, expected) : replace(at, expected, entry));
};
