import { EX_NOPERM, FatalError } from '@loomcli/core';

// What every way of starting the Agent shares: `serve`, and the units that run it. It imports
// nothing of the Agent's, so `serve`, `./service.ts`, and the LaunchDaemon all import it without a
// cycle.

/**
 * The address the Agent listens on when neither `--listen` nor `HANDSPIKE_AGENT_LISTEN` is given:
 * the loopback, one port above the Hub's default, so a Hub and an Agent on one Node do not collide.
 * Serving at the Node's identity (ADR-0033) waits for the Agent to check the Hub's credential.
 */
export const defaultListen = '127.0.0.1:7421';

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
