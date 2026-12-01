import { join } from 'node:path';

// The Agent's LaunchDaemon on macOS: a launchd job in the `system` domain that runs as the account
// the Agent manages, so it starts at boot with nobody logged in, and keeps running through logouts,
// without root. Loom's service plugin offers only a launchd agent in the console user's `gui/<uid>`
// domain, which starts at login and stops at logout; the plugin exposes no seam to replace its
// macOS backend, so the Agent writes and drives this job itself. Once proven, it is offered to Loom
// as a feature of its service plugin.

/** The folder launchd reads system daemons from. Only root may write to it. */
export const launchDaemonsFolder = '/Library/LaunchDaemons';

/** The job's file: the label with `.plist`, in `launchDaemonsFolder`. */
export function daemonPath(label: string): string {
  return join(launchDaemonsFolder, `${label}.plist`);
}

/** The resolved values the job's file is written from. */
export type DaemonValues = {
  /** The job's label, the Loom unit's label. */
  readonly label: string;
  /** The program and its words, such as the Agent binary's absolute path and `serve`. */
  readonly words: readonly [string, ...string[]];
  /** The account the job runs as: the account the Agent manages, never root. */
  readonly account: string;
  /** That account's home folder, absolute. The job runs from it. */
  readonly home: string;
  /** The variables the job sets, from `serviceEnvironment`; they never hold a secret. */
  readonly environment: readonly (readonly [name: string, value: string])[];
  /** The absolute file the job's standard output and standard error go to. */
  readonly output: string;
  /** The stop timeout in milliseconds, or none. */
  readonly stopTimeout: number | undefined;
};

/**
 * The job's property list, the same keys Loom's `launchdPlist` writes for its launchd agent, with
 * the keys a daemon that runs as an account needs added:
 *
 * - `Label`, `ProgramArguments`, `WorkingDirectory` (the home), `RunAtLoad` true, `KeepAlive` true,
 *   `ThrottleInterval` 10, `EnvironmentVariables`, `StandardOutPath` and `StandardErrorPath` (the
 *   output), and `ExitTimeOut` when a stop timeout is set, as Loom writes them.
 * - `UserName` (the account) and `InitGroups` true, so the job runs as the account with its groups.
 * - `HOME`, `USER`, and `LOGNAME` in `EnvironmentVariables`, set to the account's, since launchd
 *   gives a system job none of the account's login environment.
 *
 * Every string is escaped for XML. Throws for a value that holds a control character, as Loom
 * refuses one in a unit.
 */
export function daemonPlist(_values: DaemonValues): string {
  throw new Error('not implemented');
}
