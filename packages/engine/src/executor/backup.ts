import { dirname } from 'node:path';

import { resolvePath } from './executor.js';
import type { Executor, ExpectedEntry, NewEntry } from './executor.js';
import { childPath, executorPath } from './path.js';

/** The backup one apply or one run makes of what it replaces or deletes. */
export type Backup = {
  /**
   * Copies what is at `path`, absolute or home-relative, into the backup folder, named by the path
   * on disk (`Executor.physicalPath`): under `home/` for a path that is the home on disk or lies
   * in it, where the home on disk is the executor's home with every link followed, and under
   * `root/` for any other. A path that fails the executor's path rule rejects, and records nothing.
   * The backup holds what was there before the run: a path backed up once is never saved again, a
   * path that was absent the first time stays recorded as absent, and backing up a folder never
   * overwrites a file inside it saved earlier, nor copies one recorded as absent. A backup that
   * would put one kind of thing where another was saved, such as a link where a folder is, rejects.
   * A path recorded as absent is cleared out of the backup only where this call brought it: inside
   * a folder this call created by copying it whole, the one for `path` or one inside it, and only
   * where the filesystem finds the absent path at its own text inside that copy, never through a
   * link the copy kept. So nothing an earlier call saved is ever removed, and nothing outside the
   * backup is. A path that holds the backup folder on disk, as the home does when the backup is
   * kept under it, rejects before anything is copied or recorded. On a backup volume that ignores
   * the difference, two sources of one kind that differ only in spelling have one place in the
   * backup: the second is not saved, and resolves where the first went.
   * Resolves where it went, as `~/` when it is in the home, or null when nothing was at the path
   * before the run.
   */
  backup(path: string): Promise<string | null>;
  /** Request a verified backup from the executor only for the first change at this path. */
  changeWithBackup(path: string, expected: ExpectedEntry, next: NewEntry): Promise<string | null>;
};

/** Where one apply or run backs up what it replaces: `~/.local/state/handspike/backups/<stamp>`. */
export function backupDirFor(home: string, now: Date): string {
  return childPath(
    home,
    `.local/state/handspike/backups/${now.toISOString().replace(/[:.]/g, '-')}`,
  );
}

/**
 * A backup into `backupDir`, which goes through the executor's path rule, with its own record of
 * the paths it has saved and found absent, so one is made for each apply or run.
 */
export function createBackup(executor: Executor, backupDir: string): Backup {
  const home = executor.home;
  const dir = executorPath(backupDir);
  const saved = new Set<string>();
  const absent = new Set<string>();
  const shown = (path: string): string => shownFrom(home, path);

  async function locate(path: string) {
    // Copied from the path as given, and named, with the records of what is saved and absent,
    // by where the filesystem finds it, so two spellings that reach one entry on disk get one
    // backup.
    const from = resolvePath(executor, path);
    const realHome = await executor.physicalPath(home, { follow: true });
    const named = await executor.physicalPath(from);
    const inHome = inside(realHome, named);
    const target =
      inHome === null
        ? under(childPath(dir, 'root'), named.slice(1))
        : under(childPath(dir, 'home'), inHome);
    if (inside(named, await executor.physicalPath(dir, { follow: true })) !== null) {
      throw new Error(`${shown(from)}: holds the backup folder ${shown(dir)}`);
    }
    for (let at = target; at !== dirname(at); at = dirname(at)) {
      if (absent.has(at)) {
        return { from, target, prior: null };
      }
      if (saved.has(at)) {
        return {
          from,
          target,
          prior: (await executor.stat(target)) === null ? null : shown(target),
        };
      }
    }
    return { from, target, prior: undefined };
  }

  return {
    async changeWithBackup(path, expected, next) {
      const { from, target, prior } = await locate(path);
      if (prior !== undefined) {
        await executor.guardedChange(from, expected, next);
        return prior;
      }
      if (expected === null) {
        // A refused creation found an entry there, which a later change of the run must save.
        await executor.guardedChange(from, expected, next);
        absent.add(target);
        return null;
      }
      const existing = await executor.stat(target);
      if (existing !== null && existing.type !== ('targetHash' in expected ? 'symlink' : 'file')) {
        throw new Error(`${shown(from)}: the backup already holds a different kind of thing there`);
      }
      try {
        await executor.guardedChange(from, expected, next, existing === null ? target : undefined);
      } catch (error) {
        // Displacement can fail after committing the first backup. Remember it even if a
        // later operation finds a different kind of entry. Preserve the recovery diagnostic.
        if (await executor.stat(target).catch(() => null)) {
          saved.add(target);
        }
        throw error;
      }
      saved.add(target);
      return shown(target);
    },
    async backup(path) {
      const { from, target, prior } = await locate(path);
      if (prior !== undefined) {
        return prior;
      }
      if ((await executor.stat(from)) === null) {
        absent.add(target);
        return null;
      }
      const copiedWhole: string[] = [];
      await copyMissing(executor, from, target, (at) => saved.has(at) || absent.has(at), {
        shown,
        copiedWhole,
      });
      // A folder this call copied whole brings what the run created in it since finding it
      // absent. Each is removed only inside such a folder, so nothing an earlier call saved is
      // touched, and only where the filesystem finds it exactly where its text says inside that
      // copy: the copy keeps links as links, and removing through one would delete what it points
      // at, inside the backup or outside it.
      for (const folder of copiedWhole) {
        const copied = await executor.physicalPath(folder);
        for (const at of absent) {
          const rest = inside(folder, at);
          if (rest === null || rest === '') {
            continue;
          }
          const reached = await executor.physicalPath(at).catch(() => null);
          if (reached === childPath(copied, rest)) {
            await executor.remove(at);
          }
        }
      }
      saved.add(target);
      return shown(target);
    },
  };
}

/**
 * What follows `folder` in `path`: `''` for the folder itself, the rest for a path inside it, and
 * null for any other. Every path lies in `/`.
 */
function inside(folder: string, path: string): string | null {
  if (path === folder) {
    return '';
  }
  if (folder === '/') {
    return path.slice(1);
  }
  return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null;
}

/** `rest` under `folder`, or the folder itself when `rest` is empty. */
const under = (folder: string, rest: string): string =>
  rest === '' ? folder : childPath(folder, rest);

/** The path as `~` or `~/…` when it is the home or in it, and as given otherwise. */
function shownFrom(home: string, path: string): string {
  const rest = inside(home, path);
  return rest === null ? path : rest === '' ? '~' : `~/${rest}`;
}

/**
 * Copies what is at `from` to `to`, keeping every file and folder already under `to`, and copying
 * nothing into a path `kept` names or under one. Each path it copies whole is added to
 * `copiedWhole`.
 */
async function copyMissing(
  executor: Executor,
  from: string,
  to: string,
  kept: (path: string) => boolean,
  report: { shown: (path: string) => string; copiedWhole: string[] },
): Promise<void> {
  for (let at = to; at !== dirname(at); at = dirname(at)) {
    if (kept(at)) {
      return;
    }
  }
  const existing = await executor.stat(to);
  if (existing === null) {
    await executor.copy(from, to);
    report.copiedWhole.push(to);
    return;
  }
  if ((await executor.stat(from))?.type !== existing.type) {
    throw new Error(
      `${report.shown(from)}: the backup already holds a different kind of thing there`,
    );
  }
  if (existing.type !== 'directory') {
    return;
  }
  for (const name of (await executor.list(from)) ?? []) {
    await copyMissing(executor, childPath(from, name), childPath(to, name), kept, report);
  }
}
