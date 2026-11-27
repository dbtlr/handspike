import { dirname, join } from 'node:path';

import { resolvePath } from './executor.js';
import type { Executor } from './executor.js';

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
};

/**
 * A backup into `backupDir`, which goes through the executor's path rule, with its own record of
 * the paths it has saved and found absent, so one is made for each apply or run.
 */
export function createBackup(executor: Executor, backupDir: string): Backup {
  const home = executor.home;
  const saved = new Set<string>();
  const absent = new Set<string>();
  const shown = (path: string): string =>
    path === home ? '~' : path.startsWith(`${home}/`) ? `~/${path.slice(home.length + 1)}` : path;

  return {
    async backup(path) {
      // Copied from the path as given, and named, with the records of what is saved and absent,
      // by where the filesystem finds it, so two paths that read the same as text but are
      // different on disk get a backup each.
      const from = resolvePath(executor, path);
      // `.` as the last part names the home folder itself, resolved.
      const realHome = await executor.physicalPath(`${home}/.`);
      const named = await executor.physicalPath(from);
      const target = named.startsWith(`${realHome}/`)
        ? join(backupDir, 'home', named.slice(realHome.length + 1))
        : join(backupDir, 'root', named.replace(/^\/+/, ''));
      for (let at = target; at !== dirname(at); at = dirname(at)) {
        if (absent.has(at)) {
          return null;
        }
        if (saved.has(at)) {
          return (await executor.stat(target)) === null ? null : shown(target);
        }
      }
      if ((await executor.stat(from)) === null) {
        absent.add(target);
        return null;
      }
      await copyMissing(executor, from, target, (at) => saved.has(at) || absent.has(at));
      // A folder copied whole brings what the run created in it since finding it absent. Each is
      // removed only where the filesystem finds it exactly where its text says inside this copy:
      // the copy keeps links as links, and removing through one would delete what it points at,
      // inside the backup or outside it.
      const copied = await executor.physicalPath(target);
      for (const at of absent) {
        if (!at.startsWith(`${target}/`)) {
          continue;
        }
        const reached = await executor.physicalPath(at).catch(() => null);
        if (reached === `${copied}${at.slice(target.length)}`) {
          await executor.remove(at);
        }
      }
      saved.add(target);
      return shown(target);
    },
  };
}

/**
 * Copies what is at `from` to `to`, keeping every file and folder already under `to`, and copying
 * nothing into a path `kept` names or under one.
 */
async function copyMissing(
  executor: Executor,
  from: string,
  to: string,
  kept: (path: string) => boolean,
): Promise<void> {
  for (let at = to; at !== dirname(at); at = dirname(at)) {
    if (kept(at)) {
      return;
    }
  }
  const existing = await executor.stat(to);
  if (existing === null) {
    await executor.copy(from, to);
    return;
  }
  if ((await executor.stat(from))?.type !== existing.type) {
    const home = executor.home;
    const shown = from.startsWith(`${home}/`) ? `~/${from.slice(home.length + 1)}` : from;
    throw new Error(`${shown}: the backup already holds a different kind of thing there`);
  }
  if (existing.type !== 'directory') {
    return;
  }
  for (const name of (await executor.list(from)) ?? []) {
    // Not join, which would apply a `..` in `from` as text.
    await copyMissing(executor, `${from.replace(/\/+$/, '')}/${name}`, join(to, name), kept);
  }
}
