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
// Only the Agent's account may enter the folder. A folder the Agent makes is mode 0700 and each
// file in it mode 0600, and the Agent refuses a folder another account owns or that the group or
// others may write to. The Agent makes its own folder at start, as its own account; no installer,
// root least of all, creates anything in it.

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
 * The state folder, or a file the Agent keeps in it, is owned by another account, is not a folder,
 * or may be written by the group or others. The Agent changes nothing and does not start.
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
 * Makes the state folder with mode 0700 when it is missing, its parents included, and checks it:
 * throws `UnsafeStateFolderError`, changing nothing, when it is not a folder (a link to one
 * included, checked with `lstat`), is owned by another account than `uid`, or may be written by the
 * group or others. Makes `moved-aside/` and `staged/` inside it the same way.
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
 * The lock is SQLite's: `agent.lock` is a SQLite database opened with `PRAGMA locking_mode =
 * EXCLUSIVE` and `busy_timeout = 0`, and one write takes the exclusive lock, which SQLite then holds
 * until the connection closes. SQLite's locks are the operating system's advisory file locks, so
 * the kernel releases one when its process dies, however it dies. Nothing else in the process opens
 * the file. Bun has no `flock`, and this needs no foreign-function call.
 */
export function lockStateFolder(_paths: AgentStatePaths): StateLock {
  throw new Error('not implemented');
}

/**
 * Removes the temporary files a crash may leave beside the add-only files, `<name>.tmp-<random>`,
 * under the lock and before either file is read. A leftover `log.next/` is not this function's:
 * `openLocalLog` either finishes the swap it belongs to or removes it.
 */
export function removeLeftovers(_paths: AgentStatePaths): void {
  throw new Error('not implemented');
}
