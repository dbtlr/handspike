import { EX_CONFIG, EX_NOPERM, EX_NOUSER, EX_USAGE, FatalError } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import type { ServiceDetail } from '@loomcli/plugins/service';

import type { DaemonValues } from './plist.js';

// Installing, controlling, and reading the Agent's LaunchDaemon with `launchctl` in the `system`
// domain. Every change needs root; reading the job's state does not. Each call runs through
// `host.spawn`, so a test states what `launchctl` and `dscl` answer.

/** What a call needs from the run. */
export type DaemonRun = {
  readonly host: Host;
  readonly signal: AbortSignal;
};

/** An account the daemon may run as, from its directory record. */
export type Account = {
  readonly name: string;
  readonly uid: number;
  readonly home: string;
};

/** What `launchctl print system/<label>` and the file system say about the job. */
export type DaemonState = {
  /** Whether the job's file is in `launchDaemonsFolder`. */
  readonly installed: boolean;
  /** Whether launchd lists the job in the `system` domain. A stopped job is installed but not loaded. */
  readonly loaded: boolean;
  /** Whether launchd reports a running process for it. */
  readonly running: boolean;
  /** launchd's state word, or `not installed`, `not loaded`, or `unknown`. */
  readonly state: string;
  readonly pid?: number;
  /** The account the installed job runs as, from its `UserName`. */
  readonly account?: string;
};

/** A change to the LaunchDaemon was asked for by an account other than root. */
export class DaemonNeedsRootError extends FatalError {
  static override readonly code = 'daemon-needs-root';
  static override readonly exitCode = EX_NOPERM;

  constructor(child: string) {
    super(
      `The Agent runs as a LaunchDaemon on this Node, and only root may change it. Run handspike-agent service ${child} with sudo.`,
    );
    this.name = 'DaemonNeedsRootError';
  }
}

/**
 * Root ran `service install` on macOS without naming the account the Agent manages with
 * `--account`, or named root itself. The daemon never runs as root (ADR-0033).
 */
export class DaemonAccountMissingError extends FatalError {
  static override readonly code = 'daemon-account-missing';
  static override readonly exitCode = EX_USAGE;

  constructor() {
    super(
      'Name the account the Agent runs as with --account, such as sudo handspike-agent service install --account user. The Agent never runs as root.',
    );
    this.name = 'DaemonAccountMissingError';
  }
}

/** The account `--account` names has no directory record, or no absolute home. */
export class UnknownAccountError extends FatalError {
  static override readonly code = 'unknown-account';
  static override readonly exitCode = EX_NOUSER;

  constructor(account: string) {
    super(`The account ${account} does not exist on this Node, or has no home folder.`);
    this.name = 'UnknownAccountError';
  }
}

/**
 * The account's login-session agent from Loom's plugin is installed, so the daemon would run a
 * second Agent on the same state folder and address.
 */
export class GuiAgentInstalledError extends FatalError {
  static override readonly code = 'gui-agent-installed';
  static override readonly exitCode = EX_CONFIG;

  constructor(account: string) {
    super(
      `The Agent is installed in ${account}'s login session. Run handspike-agent service uninstall as ${account} first, then install the LaunchDaemon again.`,
    );
    this.name = 'GuiAgentInstalledError';
  }
}

/**
 * The account's record: its user ID and home from `dscl . -read /Users/<name> UniqueID
 * NFSHomeDirectory`. Throws `UnknownAccountError` when it has none, and `DaemonAccountMissingError`
 * for root, user ID 0.
 */
export function lookUpAccount(_run: DaemonRun, _name: string): Promise<Account> {
  throw new Error('not implemented');
}

/**
 * Whether the account's login-session agent file is in its `Library/LaunchAgents`, by `lstat`
 * alone: root opens nothing in the home and follows no link there.
 */
export function guiAgentInstalled(_account: Account, _label: string): boolean {
  throw new Error('not implemented');
}

/**
 * Installs or reinstalls the job, root only:
 *
 * 1. Throws `DaemonNeedsRootError` when the process is not root, and `GuiAgentInstalledError` when
 *    `guiAgentInstalled` says the account's login-session agent is installed.
 * 2. Makes `daemonLogFolder` owned by root and group `wheel`, mode 0755, refusing a folder already
 *    there that is a link, is owned by another account, or may be written by the group or others.
 * 3. Writes the job's file, owned by root and `wheel`, mode 0644 as launchd requires, through a new
 *    file opened with `O_CREAT | O_EXCL` and a rename. A file already holding the same text is not
 *    rewritten.
 * 4. When the job is loaded: `launchctl bootout system/<label>`, waiting until launchd no longer
 *    lists it, when the file changed, or `kickstart -k` when it did not. Then `launchctl bootstrap
 *    system <file>`, which starts it.
 *
 * The state folder named in `values.environment` is only a path here: the Agent makes it.
 */
export function installDaemon(_run: DaemonRun, _values: DaemonValues): Promise<void> {
  throw new Error('not implemented');
}

/** Boots the job out of the `system` domain, waits until launchd no longer lists it, and removes its file. Root only. */
export function uninstallDaemon(_run: DaemonRun, _label: string): Promise<void> {
  throw new Error('not implemented');
}

/**
 * `start`, `stop`, and `restart` for an installed job, root only, as Loom's macOS backend does for
 * its agent: `stop` boots the job out (`launchctl bootout system/<label>`, waiting until launchd no
 * longer lists it), so `KeepAlive` cannot start it again during a reinstall, and the file stays;
 * `start` bootstraps it again (`launchctl bootstrap system <file>`), or kickstarts it when it is
 * still loaded; `restart` runs `kickstart -k system/<label>` on a loaded job and `start` on one that
 * is not. A stopped job also starts again at the next boot, since its file stays in place.
 */
export function controlDaemon(
  _run: DaemonRun,
  _label: string,
  _verb: 'restart' | 'start' | 'stop',
): Promise<void> {
  throw new Error('not implemented');
}

/** Reads the job's state with `launchctl print system/<label>` and its file, neither of which needs root. */
export function readDaemon(_run: DaemonRun, _label: string): Promise<DaemonState> {
  throw new Error('not implemented');
}

/**
 * The rows `service status` adds for the daemon: the domain (`system`), the account it runs as, the
 * Agent's health asked at the `HANDSPIKE_AGENT_LISTEN` the installed job sets (see
 * `installedUnitVariables`), and, when the account's login-session agent is installed too, a
 * `conflict` row saying both are installed and that `handspike-agent service uninstall`, run as the
 * account, removes the login-session one.
 */
export function daemonDetails(
  _run: DaemonRun,
  _state: DaemonState,
): Promise<readonly ServiceDetail[]> {
  throw new Error('not implemented');
}
