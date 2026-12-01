import { EX_CONFIG, EX_NOPERM, EX_USAGE, FatalError } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import type { ServiceDetail } from '@loomcli/plugins/service';

import type { DaemonValues } from './plist.js';

// Installing, controlling, and reading the Agent's LaunchDaemon with `launchctl` in the `system`
// domain. Every change needs root; reading the job's state does not. Each call runs through
// `host.spawn`, so a test states what `launchctl` answers.

/** What a call needs from the run. */
export type DaemonRun = {
  readonly host: Host;
  readonly signal: AbortSignal;
};

/** What `launchctl print system/<label>` and the file system say about the job. */
export type DaemonState = {
  /** Whether the job's file is in `launchDaemonsFolder`. */
  readonly installed: boolean;
  /** Whether launchd reports a running process for it. */
  readonly running: boolean;
  /** launchd's state word, or `not installed`, `not loaded`, or `unknown`. */
  readonly state: string;
  readonly pid?: number;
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
 * Root ran `service install` on macOS without naming the account the Agent manages, by
 * `--account` or `HANDSPIKE_AGENT_ACCOUNT`, or named root itself. The daemon never runs as root
 * (ADR-0033).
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

/**
 * The console user's launchd agent, which `service install` without root installs through Loom,
 * is installed for the account, so the daemon would run a second Agent on the same address.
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
 * Writes the job's file, owned by root and group `wheel`, mode 0644 as launchd requires, through a
 * new file and a rename, then boots the job out of the `system` domain when it is loaded and bootstraps
 * it again, which starts it. A file already holding the same text is not rewritten, and a loaded
 * job is kickstarted with `-k` instead. Makes the folder of `values.output` and gives it to the
 * account, mode 0700.
 *
 * Throws `DaemonNeedsRootError` when the process is not root, and `GuiAgentInstalledError` when the
 * account's launchd agent file from Loom's plugin is in its `Library/LaunchAgents`.
 */
export function installDaemon(_run: DaemonRun, _values: DaemonValues): Promise<void> {
  throw new Error('not implemented');
}

/** Boots the job out of the `system` domain, waits until launchd no longer lists it, and removes its file. Root only. */
export function uninstallDaemon(_run: DaemonRun, _label: string): Promise<void> {
  throw new Error('not implemented');
}

/**
 * `start`, `stop`, and `restart` for an installed job, root only: `kickstart`, `kill SIGTERM`, and
 * `kickstart -k` on `system/<label>`. A stopped job starts again at the next boot, as `KeepAlive`
 * keeps it; `uninstall` is how to keep it stopped.
 */
export function controlDaemon(
  _run: DaemonRun,
  _label: string,
  _verb: 'restart' | 'start' | 'stop',
): Promise<void> {
  throw new Error('not implemented');
}

/** Reads the job's state with `launchctl print system/<label>`, which needs no root. */
export function readDaemon(_run: DaemonRun, _label: string): Promise<DaemonState> {
  throw new Error('not implemented');
}

/**
 * The rows `service status` adds for the daemon: the domain (`system`), the account it runs as,
 * and the Agent's health from the shared probe.
 */
export function daemonDetails(
  _run: DaemonRun,
  _state: DaemonState,
): Promise<readonly ServiceDetail[]> {
  throw new Error('not implemented');
}
