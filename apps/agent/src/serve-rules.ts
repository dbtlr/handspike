import { isLoopbackHost, parseListen } from '@handspike/service/listen.js';
import { EX_CONFIG, EX_NOPERM, EX_USAGE, FatalError } from '@loomcli/core';

// What every way of starting the Agent shares: `serve`, and the units that run it. It imports
// nothing of the Agent's, so `serve`, `./service.ts`, and the LaunchDaemon all import it without a
// cycle.

/**
 * The address the Agent listens on when neither `--listen` nor `HANDSPIKE_AGENT_LISTEN` is given:
 * the loopback, one port above the Hub's default, so a Hub and an Agent on one Node do not collide.
 */
export const defaultListen = '127.0.0.1:7421';

/**
 * The Agent's listen address is not a loopback address. Its listener serves only health, for the
 * service manager and `service status` on the Node itself (ADR-0054), so it never takes another.
 */
export class ListenNotLoopbackError extends FatalError {
  static override readonly code = 'listen-not-loopback';
  static override readonly exitCode = EX_USAGE;

  constructor(value: string) {
    super(
      `The listen address ${JSON.stringify(value)} is not a loopback address. The Agent's listener serves only health, on the loopback address: give one such as ${defaultListen}.`,
    );
    this.name = 'ListenNotLoopbackError';
  }
}

/**
 * The Agent's listen address: `parseListen`'s address (`@handspike/service/listen.js`), which throws
 * `InvalidListenError` for one that is not host:port, when its host is a loopback address by
 * `isLoopbackHost`, else `ListenNotLoopbackError`.
 */
export function parseAgentListen(value: string): { hostname: string; port: number } {
  const address = parseListen(value);
  if (!isLoopbackHost(address.hostname)) {
    throw new ListenNotLoopbackError(value);
  }
  return address;
}

/** The check-in interval when `--check-in-interval` is not given: 15 minutes (ADR-0043). */
export const defaultCheckInSeconds = 900;

/**
 * The Agent was started on a system without user IDs, where it cannot check that its state folder
 * is its own account's.
 */
export class NoUserIdsError extends FatalError {
  static override readonly code = 'no-user-ids';

  constructor() {
    super('The Agent runs only on a system with user IDs, such as Linux or macOS.');
    this.name = 'NoUserIdsError';
  }
}

/**
 * `serve`, or `service install` on Linux, was started as root. The Agent runs as the account it
 * manages, never as root (ADR-0033).
 */
export class RunsAsRootError extends FatalError {
  static override readonly code = 'runs-as-root';
  static override readonly exitCode = EX_NOPERM;

  constructor() {
    super(
      'The Agent never runs as root. Run handspike-agent as the account it manages, which also installs its service to run as that account.',
    );
    this.name = 'RunsAsRootError';
  }
}

/**
 * The variable that marks a `serve` started by the macOS login-session agent, Loom's launchd agent,
 * and its value, `loginSessionUnit`. `serviceEnvironment` of `./service.ts` writes it into that unit;
 * the LaunchDaemon never sets it.
 */
export const unitMarkerVariable = 'HANDSPIKE_AGENT_UNIT';

/** The value of `unitMarkerVariable` in the login-session agent. */
export const loginSessionUnit = 'login-session';

/**
 * The login-session agent started `serve` while the Agent's LaunchDaemon is installed. Root never
 * reads the account's home, so the daemon's install cannot find a login-session agent that is not
 * loaded; such an agent, loaded at the account's next login, would run a second Agent, which the
 * state folder's lock and the listen address stop only when both match the daemon's.
 */
export class LoginSessionBesideDaemonError extends FatalError {
  static override readonly code = 'login-session-beside-daemon';
  static override readonly exitCode = EX_CONFIG;

  constructor() {
    super(
      'The Agent runs as a LaunchDaemon on this Node, so its login-session agent does not run. Run handspike-agent service uninstall as this account, without sudo, to remove the login-session agent.',
    );
    this.name = 'LoginSessionBesideDaemonError';
  }
}
