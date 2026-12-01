import { join } from 'node:path';

// The Agent's LaunchDaemon on macOS: a launchd job in the `system` domain that runs as the account
// the Agent manages, so it starts at boot with nobody logged in, and keeps running through logouts,
// without root. Loom's service plugin offers only a launchd agent in the console user's `gui/<uid>`
// domain, which starts at login and stops at logout; the plugin exposes no seam to replace its
// macOS backend, so the Agent writes and drives this job itself. Once proven, it is offered to Loom
// as a feature of its service plugin.
//
// Root writes the job's file and the log folder below, both outside the account's home, and never
// creates, opens, changes the owner or mode of, or follows a link in anything under that home. The
// Agent makes its own state folder at its first start, as the account.

/** The folder launchd reads system daemons from. Only root may write to it. */
export const launchDaemonsFolder = '/Library/LaunchDaemons';

/**
 * The folder the daemon's console output goes to, one file per account. launchd opens
 * `StandardOutPath` itself and creates a missing file owned by `UserName` (launchd.plist(5)), so a
 * path in the account's home would let the account point root at any file through a link. Under
 * this folder, which root owns and only root may write, the account can plant nothing.
 */
export const daemonLogFolder = '/Library/Logs/handspike-agent';

/** The job's file: the label with `.plist`, in `launchDaemonsFolder`. */
export function daemonPath(label: string): string {
  return join(launchDaemonsFolder, `${label}.plist`);
}

/**
 * The start of the name of a temporary file the install writes the job's file through, in
 * `launchDaemonsFolder`. It does not end in `.plist`, so launchd never loads a leftover.
 */
export function daemonTemporaryPrefix(label: string): string {
  return `${label}.plist.tmp-`;
}

/** The daemon's console output file for one account. */
export function daemonLogPath(account: string): string {
  return join(daemonLogFolder, `${account}.log`);
}

/** The resolved values the job's file is written from. */
export type DaemonValues = {
  /** The job's label, the Loom unit's label. */
  readonly label: string;
  /** The program and its words, such as the Agent binary's absolute path and `serve`. */
  readonly words: readonly [string, ...string[]];
  /** The account the job runs as: the account the Agent manages, never root. */
  readonly account: string;
  /** That account's home folder, from its directory record. The job runs from it. */
  readonly home: string;
  /**
   * The variables the job sets, each name once: `HOME`, `USER`, and `LOGNAME` from the account's
   * record, `HANDSPIKE_AGENT_STATE` as an absolute path, and `HANDSPIKE_AGENT_LISTEN`, both always.
   * They never hold a secret, since the file is readable by every account.
   */
  readonly environment: readonly (readonly [name: string, value: string])[];
};

/**
 * The job's property list, the keys Loom's `launchdPlist` writes for its launchd agent with the keys
 * a daemon that runs as an account needs:
 *
 * - `Label`, `ProgramArguments`, `WorkingDirectory` (the home), `RunAtLoad` true, `KeepAlive` true,
 *   `ThrottleInterval` 10, and `EnvironmentVariables`, as Loom writes them.
 * - `UserName` (the account) and `InitGroups` true, so the job runs as the account with its groups.
 * - `StandardOutPath` and `StandardErrorPath`: `daemonLogPath(account)`.
 * - `Umask` 63 (octal 077), so the log file launchd creates, and every file the Agent makes, is the
 *   account's alone.
 *
 * Every string is escaped for XML. Throws for a value that holds a control character, as Loom
 * refuses one in a unit, and for an environment name given twice.
 */
export function daemonPlist(_values: DaemonValues): string {
  throw new Error('not implemented');
}
