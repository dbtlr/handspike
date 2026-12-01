import { join } from 'node:path';

import { EX_CONFIG, EX_NOPERM, EX_TEMPFAIL, FatalError } from '@loomcli/core';

// The Agent's state folder and the files in it. It holds two kinds of state that age differently
// (ADR-0040):
//
// - The state-shift log, in its own folder `log/`, which a version may migrate and which a version
//   that cannot read it moves aside, whole, into `moved-aside/`.
// - The add-only files every version reads and none moves aside: the credential store
//   `credentials.json` and the update record `update.json`. The statuses the Agent has not yet
//   delivered join them when runs are built.
//
// Beside them sit the lock file `agent.lock`, held for the life of the process, and `staged/`, the
// binaries an accepted update call staged.
//
// Only the Agent's account may enter the folder, and no other account may replace it or any folder
// above it. The folder is mode 0700 and each file in it mode 0600. The Agent makes its own folder
// at start, as its own account; no installer, root least of all, creates anything in it, and no
// service writes its console output into it.

/** Neither `XDG_STATE_HOME` nor `HOME` names a folder to keep the Agent's state in. */
export class NoStateFolderError extends FatalError {
  static override readonly code = 'no-state-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'The Agent cannot find a folder for its state: XDG_STATE_HOME and HOME are both unset or not absolute paths. Set one of them, or pass --state with the folder.',
    );
    this.name = 'NoStateFolderError';
  }
}

/**
 * The state folder, a folder above it, or a file the Agent keeps in it fails `prepareStateFolder`'s
 * checks. The Agent changes nothing and does not start.
 */
export class UnsafeStateFolderError extends FatalError {
  static override readonly code = 'unsafe-state-folder';
  static override readonly exitCode = EX_NOPERM;

  constructor(path: string, why: string) {
    super(
      `The Agent will not keep its state in ${path}: ${why}. Give the folder to the Agent's account with mode 0700, or pass --state with another folder.`,
    );
    this.name = 'UnsafeStateFolderError';
  }
}

/** Another Agent process holds the state folder's lock. */
export class StateFolderLockedError extends FatalError {
  static override readonly code = 'state-folder-locked';
  static override readonly exitCode = EX_TEMPFAIL;

  constructor(folder: string) {
    super(
      `Another Agent is already running with the state folder ${folder}. Stop it first, or pass --state with another folder.`,
    );
    this.name = 'StateFolderLockedError';
  }
}

/** The files and folders of one state folder, every path absolute. */
export type AgentStatePaths = {
  /** The state folder itself. */
  readonly folder: string;
  /** The lock file, held for the life of the process. */
  readonly lock: string;
  /** The live state-shift log's folder: the database and its `-wal`, `-shm`, and `-journal` files. */
  readonly logFolder: string;
  /** The live state-shift log's SQLite database, in `logFolder`. */
  readonly log: string;
  /**
   * Where a new log is built before it replaces the live one, so a crash never leaves a log folder
   * half made (see `state/log.ts`).
   */
  readonly nextLogFolder: string;
  /** Where log folders this version cannot read are moved, one folder per move. */
  readonly movedAside: string;
  /** The credential store. */
  readonly credentials: string;
  /** The update record: the attempt staged or expected, and the last attempt completed. */
  readonly update: string;
  /** The binaries an accepted update call staged, in a folder named for the attempt. */
  readonly staged: string;
};

/** The paths of the files in a state folder. */
export function agentStatePaths(folder: string): AgentStatePaths {
  const logFolder = join(folder, 'log');
  return {
    credentials: join(folder, 'credentials.json'),
    folder,
    lock: join(folder, 'agent.lock'),
    log: join(logFolder, 'agent.db'),
    logFolder,
    movedAside: join(folder, 'moved-aside'),
    nextLogFolder: join(folder, 'log.next'),
    staged: join(folder, 'staged'),
    update: join(folder, 'update.json'),
  };
}

/**
 * The state folder when `--state` is not given: `handspike-agent` under `XDG_STATE_HOME`, else under
 * `HOME/.local/state`. A variable that is unset, empty, or not an absolute path is skipped. Throws
 * `NoStateFolderError` when neither is usable. An installed unit always names its folder in
 * `HANDSPIKE_AGENT_STATE`, so this applies to an Agent run by hand.
 *
 * This resolution is the Hub's `defaultDatabasePath` with another folder name. Both move to the
 * shared service package, as one function over the program's folder name.
 */
export function defaultStateFolder(_env: Readonly<Record<string, string | undefined>>): string {
  throw new Error('not implemented');
}

/**
 * Makes and checks the state folder, throwing `UnsafeStateFolderError` at the first check that fails:
 *
 * 1. The folders above it. Resolves the deepest one that exists with `realpath`, and checks it and
 *    every folder above it up to `/`: each must be owned by root or by `uid`, and writable by no
 *    group or others, unless it is owned by root and has the sticky bit, as `/tmp` does. Otherwise
 *    another account could rename the state folder away and put its own in its place, out from
 *    under the lock. These checks change nothing.
 * 2. Makes the missing folders down to the state folder, each with mode 0700.
 * 3. The state folder, by `lstat`: it must be a folder, not a link to one, owned by `uid`, and
 *    writable by no group or others. A folder that passes is set to mode 0700, so one another tool
 *    made at 0755 is closed to other accounts.
 * 4. Makes `moved-aside/` and `staged/` inside it, mode 0700, and checks each as in step 3.
 */
export function prepareStateFolder(_paths: AgentStatePaths, _uid: number): void {
  throw new Error('not implemented');
}

/** The state folder's lock, held until `release` or the process's end. */
export type StateLock = { readonly release: () => void };

/**
 * Takes the exclusive lock on `paths.lock`, at once or not at all: throws `StateFolderLockedError`
 * when another process holds it. The Agent takes it after `prepareStateFolder` and before it reads
 * any other file in the folder, and holds it for the life of the process.
 *
 * The lock is SQLite's: `agent.lock` is a SQLite database opened with `PRAGMA busy_timeout = 0` and
 * `PRAGMA locking_mode = EXCLUSIVE`, then `BEGIN EXCLUSIVE; COMMIT`, which takes the exclusive lock
 * whether the file is new or already a database, and SQLite holds it until the connection closes.
 * A write that changes nothing, such as `BEGIN; COMMIT`, takes no lock. SQLite's locks are the
 * operating system's advisory file locks, so the kernel releases one when its process dies,
 * however it dies. Nothing else in the process opens the file. Bun has no `flock`.
 *
 * The connection stays reachable for the life of the process: the module keeps it in a
 * module-level reference until `release`, so garbage collection never closes it and drops the
 * lock. Its test takes the lock on a lock file a previous run left, and checks that a second
 * process is refused.
 */
export function lockStateFolder(_paths: AgentStatePaths): StateLock {
  throw new Error('not implemented');
}

/**
 * Removes the temporary files a crash may leave beside the credential store and the update record,
 * `<name>.tmp-<random>`, under the lock and before either file is read. A leftover `log.next/` is not this function's:
 * `openLocalLog` either finishes the swap it belongs to or removes it.
 */
export function removeLeftovers(_paths: AgentStatePaths): void {
  throw new Error('not implemented');
}
