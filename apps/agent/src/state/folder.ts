import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { syncFolder, temporarySuffix } from '@handspike/service/durable.js';
import { takeExclusiveLock } from '@handspike/service/exclusive-lock.js';
import { EX_NOPERM, EX_TEMPFAIL, FatalError } from '@loomcli/core';
import type { Host } from '@loomcli/core';

import { daemonPath } from '../launch-daemon/plist.js';
import {
  defaultAgentStateFolder,
  installedUnitVariables,
  InstalledUnitUnreadableError,
  loomUnitPath,
  serviceLabel,
} from '../service.js';
import type { UnitKind } from '../service.js';
import { errorCode, occupied } from './file-system.js';

// The Agent's state folder and the files in it. It holds two kinds of state that age differently
// (ADR-0040):
//
// - The state-shift log, in its own folder `log/`, which a version may migrate and which a version
//   that cannot read it moves aside, whole, into `moved-aside/`.
// - The desired state the Agent keeps for drift (ADR-0032), in its own folder `kept/`, apart from
//   the log so that it survives the log moving aside; a version that cannot read it moves it aside,
//   whole, into `moved-aside/` too, and starts it empty (see `./kept.ts`).
// - The files every version reads and none moves aside: the credential store `credentials.json`,
//   which only grows by adding keys, and the update record `update.json`, whose shape is closed and
//   never changes (see `./update-record.ts`). The capture scope `capture-scope.json` and the check-in
//   interval `check-in-interval.json` that the Hub last gave sit beside them, and every pairing
//   drops both (ADR-0043). The statuses the Agent has not yet delivered join
//   them when runs are built.
//
// Beside them sit the lock file `agent.lock`, held for the life of the process; `incoming/`, where
// each update call writes its binaries, into a subfolder of its own, as the body is read; and
// `staged/`, the set an accepted call staged. A call writes only into its own subfolder of
// `incoming/`, so neither a retry of the same attempt nor a call read at the same time touches
// another call's binaries or the set already staged, which a refused call must leave alone.
//
// Only the Agent's account may enter the folder, and no other account may replace it or any folder
// above it. The folder is mode 0700 and each file in it mode 0600. The Agent makes its own folder
// at start, as its own account; no installer, root least of all, creates anything in it, and no
// service writes its console output into it.
//
// The folder when `--state` is not given is `defaultAgentStateFolder(env)` of `../service.js`, which
// throws `NoStateFolderError` of `@handspike/service/state-folder.js` when neither `XDG_STATE_HOME`
// nor `HOME` is usable. An installed unit always names its folder in `HANDSPIKE_AGENT_STATE`. A Loom
// unit pins `defaultAgentStateFolder` of the installer's environment by default, so the layout below
// holds for it too. The LaunchDaemon's default ignores `XDG_STATE_HOME`, since root's environment
// is not the account's: it pins `<home>/.local/state/handspike-agent/state`, from the home in the
// account's record, which differs from the account's own default when the account sets
// `XDG_STATE_HOME`.
//
//   <state home>/                   XDG_STATE_HOME, else <home>/.local/state
//     handspike-agent/              the Agent's application folder, shared with Loom
//       installation/service.json   Loom's install record, on Linux only
//       state/                      the state folder, the Agent's own, mode 0700
//
//   <home>/.local/state/
//     handspike-agent.log           a Loom unit's console output (`serviceOutput`), always here,
//                                   so beside the application folder only when XDG_STATE_HOME
//                                   is unset
//
// The state folder is a folder of its own below the application folder, never the application
// folder itself. On Linux, Loom resolves its install record to
// `applicationDirectory('installation', 'handspike-agent')`, which is
// `<state home>/handspike-agent/installation`, and makes it before the Agent first runs, with the
// default mode: 0775 under a umask of 0002, as on Debian. Were the application folder the state
// folder, `prepareStateFolder` step 3 would refuse it as group-writable, and the service would
// restart forever. As a folder above the state folder, owned by the account, it is instead closed to
// writes by its group and others (step 2). On macOS Loom keeps its folders
// under `<home>/Library` (`Application Support/`, `Logs/`, `Caches/`), and Loom's cache folder on
// Linux is `<home>/.cache/handspike-agent`, so neither reaches this layout. The Agent's LaunchDaemon
// writes its console output under `/Library/Logs/handspike-agent/` instead (`../launch-daemon/plist.ts`).

/**
 * The state folder, a folder above it, or a file the Agent keeps in it fails `prepareStateFolder`'s
 * checks. The Agent changes nothing more and does not start; write bits it already cleared on
 * folders its own account owns stay cleared.
 */
export class UnsafeStateFolderError extends FatalError {
  static override readonly code = 'unsafe-state-folder';
  static override readonly exitCode = EX_NOPERM;

  constructor(
    path: string,
    why: string,
    remedy = "Give the folder to the Agent's account with mode 0700, or pass --state with another folder.",
  ) {
    super(`The Agent will not keep its state in ${path}: ${why}. ${remedy}`);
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

// The unit files that may name the state folder, in the order they are read: on macOS the
// LaunchDaemon, then the login-session agent of Loom's plugin; on Linux the systemd user unit.
function unitFiles(host: Pick<Host, 'env' | 'home' | 'platform'>): readonly [string, UnitKind][] {
  return host.platform === 'darwin'
    ? [
        [daemonPath(serviceLabel), 'launchd'],
        [loomUnitPath(host), 'launchd'],
      ]
    : [[loomUnitPath(host), 'systemd']];
}

/**
 * The state folder the installed unit names in `HANDSPIKE_AGENT_STATE`, from the first unit file
 * that exists, or `undefined` when none does. Throws `InstalledUnitUnreadableError`, naming the
 * file, for a unit file it cannot read.
 */
export function installedStateFolder(
  host: Pick<Host, 'env' | 'home' | 'platform'>,
): string | undefined {
  for (const [path, kind] of unitFiles(host)) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        continue;
      }
      throw new InstalledUnitUnreadableError(path);
    }
    const variables = installedUnitVariables(text, kind);
    if (variables === undefined) {
      throw new InstalledUnitUnreadableError(path);
    }
    return variables.HANDSPIKE_AGENT_STATE;
  }
  return undefined;
}

/**
 * The state folder a command runs with: `given`, the `--state` value, made absolute from the run's
 * working folder; else, for `installed-unit`, the folder the installed unit names
 * (`installedStateFolder`); else `defaultAgentStateFolder(host.env)` of `../service.js`.
 */
export function stateFolderFrom(
  host: Pick<Host, 'cwd' | 'env' | 'home' | 'platform'>,
  given: string | undefined,
  fallback: 'default' | 'installed-unit',
): string {
  if (given !== undefined) {
    return resolve(host.cwd, given);
  }
  const installed = fallback === 'installed-unit' ? installedStateFolder(host) : undefined;
  return installed ?? defaultAgentStateFolder(host.env);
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
  /** The kept desired state's folder: the database and its `-wal`, `-shm`, and `-journal` files. */
  readonly keptFolder: string;
  /** The kept desired state's SQLite database, in `keptFolder` (`kept.ts`). */
  readonly kept: string;
  /** The capture scope the Hub last gave the Agent (`capture-scope.ts`). */
  readonly captureScope: string;
  /** The network barrier survives replacement of either database. */
  readonly networkHold: string;
  /** The check-in interval the Hub last gave the Agent (`check-in-interval.ts`). */
  readonly checkInInterval: string;
  /** The last inventory sequence reserved before publication (ADR-0049). */
  readonly inventorySequence: string;
  /** The credential store. */
  readonly credentials: string;
  /**
   * The pairing request file of ADR-0053: the credentials and the pairing code of the pairing
   * request `pair` sent and has not finished (`pairing-request.ts`).
   */
  readonly pairingRequest: string;
  /** The update record: the attempt expected, and the attempts completed most recently. */
  readonly update: string;
  /**
   * Where each update call writes the binaries it carries while its body is read, in a subfolder
   * of its own named for a random identity. They move to `staged` only when the call is accepted.
   */
  readonly incoming: string;
  /**
   * The set an accepted update call staged: the call's own folder, moved here whole from
   * `incoming`, beside the attempt the update record expects. Each later accepted call supersedes it.
   */
  readonly staged: string;
};

/** The paths of the files in a state folder. */
export function agentStatePaths(folder: string): AgentStatePaths {
  const logFolder = join(folder, 'log');
  const keptFolder = join(folder, 'kept');
  return {
    captureScope: join(folder, 'capture-scope.json'),
    checkInInterval: join(folder, 'check-in-interval.json'),
    credentials: join(folder, 'credentials.json'),
    folder,
    incoming: join(folder, 'incoming'),
    inventorySequence: join(folder, 'inventory-sequence.json'),
    kept: join(keptFolder, 'kept.db'),
    keptFolder,
    lock: join(folder, 'agent.lock'),
    log: join(logFolder, 'agent.db'),
    logFolder,
    movedAside: join(folder, 'moved-aside'),
    networkHold: join(folder, 'network-hold.json'),
    nextLogFolder: join(folder, 'log.next'),
    pairingRequest: join(folder, 'pairing-request.json'),
    staged: join(folder, 'staged'),
    update: join(folder, 'update.json'),
  };
}

/** What `prepareStateFolder` does with a folder above the state folder. */
export type AncestorVerdict = 'pass' | 'close' | 'refuse';

const groupOrOtherWrite = 0o022;
const stickyBit = 0o1000;

/**
 * Judges a folder above the state folder from its owner and mode, for the running account `uid`:
 * one owned by root passes when no group or other can write it, or when it has the sticky bit; one
 * owned by `uid` passes, or is to be closed when its group or others can write it; any other is
 * refused.
 */
export function judgeAncestor(
  stats: { readonly mode: number; readonly uid: number },
  uid: number,
): AncestorVerdict {
  const writable = (stats.mode & groupOrOtherWrite) !== 0;
  if (stats.uid === 0 && uid !== 0) {
    return writable && (stats.mode & stickyBit) === 0 ? 'refuse' : 'pass';
  }
  if (stats.uid === uid) {
    return writable ? 'close' : 'pass';
  }
  return 'refuse';
}

// Makes `path` at mode 0700, unless something is already there. Gives whether it made it.
function makeFolder(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      return false;
    }
    throw error;
  }
}

// The folders above `path`, from `/` down.
function foldersAbove(path: string): string[] {
  const above: string[] = [];
  for (let current = dirname(path); ; current = dirname(current)) {
    above.unshift(current);
    if (dirname(current) === current) {
      return above;
    }
  }
}

// Refuses a folder in the state folder that is a link, not a folder, another account's, or
// writable by its group or others.
function checkOwnFolder(path: string, uid: number, remedy?: string): void {
  const stats = lstatSync(path);
  if (!stats.isDirectory()) {
    throw new UnsafeStateFolderError(path, 'it is not a folder', remedy);
  }
  if (stats.uid !== uid) {
    throw new UnsafeStateFolderError(
      path,
      `it is owned by user ID ${stats.uid}, not ${uid}`,
      remedy,
    );
  }
  if ((stats.mode & groupOrOtherWrite) !== 0) {
    throw new UnsafeStateFolderError(path, 'its group or other accounts can write it', remedy);
  }
}

/**
 * Steps 1 to 3 of `prepareStateFolder`, for any folder the Agent keeps private files in, such as the
 * CLI's credential folder: makes the missing folders down to `folder`, flushing the folder above
 * each, checks every folder above the resolved path, and checks and closes the folder itself to mode
 * 0700. Returns the resolved path. A refusal is `UnsafeStateFolderError` with `remedy`, when given,
 * as its last sentence.
 */
export function securePrivateFolder(
  folder: string,
  uid: number,
  platform: NodeJS.Platform,
  warn: (message: string) => void,
  remedy?: string,
): string {
  if (!isAbsolute(folder)) {
    throw new TypeError(
      `The state folder must be an absolute path, not ${JSON.stringify(folder)}.`,
    );
  }
  const missing: string[] = [];
  for (let current = folder; !occupied(current); current = dirname(current)) {
    missing.unshift(current);
  }
  for (const path of missing) {
    if (makeFolder(path)) {
      syncFolder(dirname(path), platform);
    }
  }

  const resolved = realpathSync(folder);
  for (const above of foldersAbove(resolved)) {
    const stats = lstatSync(above);
    const verdict = judgeAncestor(stats, uid);
    if (verdict === 'refuse') {
      throw new UnsafeStateFolderError(
        resolved,
        `the folder above it, ${above}, is owned or can be written by an account other than root and user ID ${uid}, which could put another folder in its place`,
        remedy,
      );
    }
    if (verdict === 'close') {
      chmodSync(above, stats.mode & 0o7777 & ~groupOrOtherWrite);
      warn(
        `The Agent closed ${above}, a folder above ${resolved}, to writes by its group and other accounts.`,
      );
    }
  }

  checkOwnFolder(resolved, uid, remedy);
  chmodSync(resolved, 0o700);
  return resolved;
}

/**
 * Makes and checks the state folder at `folder`, and returns its paths, built from the folder's
 * resolved path, so no later open goes through a link or a folder these checks did not see. Throws
 * `UnsafeStateFolderError` at the first check that fails:
 *
 * 1. Makes the missing folders down to `folder`, each with mode 0700, and after making each one
 *    flushes the folder above it with `syncFolder`, so the new entry survives a power loss.
 * 2. Resolves `folder` with `realpath`, and checks every folder above the resolved path up to `/`.
 *    One owned by root passes when it is writable by no group or others, or has the sticky bit, as
 *    `/tmp` does. One owned by `uid` passes, with its group and other write bits cleared, so a
 *    folder made under umask 002 is closed; `warn` is given a warning naming each folder it changed,
 *    for the Agent to log.
 *    Any other is refused: another account could rename the
 *    state folder away and put its own in its place, out from under the lock.
 * 3. The resolved state folder must be owned by `uid` and writable by no group or others. A folder
 *    that passes is set to mode 0700, so one another tool made at 0755 is closed to other accounts.
 * 4. Makes `moved-aside/`, `incoming/`, and `staged/` inside it, mode 0700, flushing the state
 *    folder after making any, and checks each with `lstat`: it must be a folder, not a link, owned
 *    by `uid` and writable by no group or others, so clearing `incoming/` or `staged/` at start
 *    never reaches outside the state folder.
 *
 * The checks read only the mode bits, so a macOS access control list on the folder, such as one a
 * restore from a backup carried, is not inspected.
 */
export function prepareStateFolder(
  folder: string,
  uid: number,
  platform: NodeJS.Platform,
  warn: (message: string) => void,
): AgentStatePaths {
  const resolved = securePrivateFolder(folder, uid, platform, warn);

  const paths = agentStatePaths(resolved);
  let made = false;
  for (const path of [paths.movedAside, paths.incoming, paths.staged]) {
    made = makeFolder(path) || made;
  }
  if (made) {
    syncFolder(resolved, platform);
  }
  for (const path of [paths.movedAside, paths.incoming, paths.staged]) {
    checkOwnFolder(path, uid);
  }
  return paths;
}

/** The state folder's lock, held until `release` or the process's end. */
export type StateLock = { readonly release: () => void };

/**
 * Takes the exclusive lock on `paths.lock`, at once or not at all: throws `StateFolderLockedError`
 * when another process holds it. The Agent takes it after `prepareStateFolder` and before it reads
 * any other file in the folder, and holds it for the life of the process. The lock is
 * `takeExclusiveLock`'s, which the kernel releases when the process dies, however it dies.
 */
export function lockStateFolder(paths: AgentStatePaths): StateLock {
  const lock = takeExclusiveLock(paths.lock);
  if (lock === undefined) {
    throw new StateFolderLockedError(paths.folder);
  }
  return lock;
}

/**
 * Removes the temporary files a crash may leave beside the credential store, the pairing request file, the update record, the capture scope,
 * the inventory sequence and the check-in interval, `<name>.tmp-<random>`, under the lock and before any of those files is read. A leftover `log.next/` is not this function's:
 * `openLocalLog` either finishes the swap it belongs to or removes it.
 */
export function removeLeftovers(paths: AgentStatePaths): void {
  const prefixes = [
    paths.credentials,
    paths.pairingRequest,
    paths.update,
    paths.captureScope,
    paths.networkHold,
    paths.checkInInterval,
    paths.inventorySequence,
  ].map((path) => `${basename(path)}${temporarySuffix}`);
  for (const name of readdirSync(paths.folder)) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) {
      unlinkSync(join(paths.folder, name));
    }
  }
}
