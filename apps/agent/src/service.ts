import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail, ServiceSettings } from '@loomcli/plugins/service';

// The Agent as a service of the platform, through Loom's service plugin: a systemd user unit on
// Linux, where lingering keeps it running after the account logs out, and on macOS a launchd agent
// in the console user's `gui/<uid>` domain. That macOS unit is the fallback: the Agent's own
// LaunchDaemon (`./launch-daemon/`) replaces it when `service install` runs as root.

/** The unit's reverse-DNS name, on both platforms and for the LaunchDaemon. */
export const serviceLabel = 'dev.handspike.agent';

/** The file the unit writes the Agent's console output to, relative to the home it runs from. */
export const serviceOutput = '.local/state/handspike-agent/agent.log';

/** The variables the unit passes to `serve`, each only when the installing host sets it. */
export const passedVariables = [
  'HANDSPIKE_AGENT_LISTEN',
  'HANDSPIKE_AGENT_STATE',
  'XDG_STATE_HOME',
  'HOME',
] as const;

/**
 * The unit's environment: the installing host's value of each of `passedVariables`, when set. A
 * relative `HANDSPIKE_AGENT_STATE` is made absolute from the installing host's working folder, since
 * the unit runs from another. The Hub's `serviceEnvironment` does the same over its own variables;
 * both become one shared function over a list of variables and the ones that are paths.
 */
export function serviceEnvironment(_host: Pick<Host, 'cwd' | 'env'>): Record<string, string> {
  throw new Error('not implemented');
}

/**
 * Asks the running Agent for its health at the address the status host's environment names, and
 * reports the answer as a `health` row, as the Hub's probe does, saying so when a program other than
 * the Agent answers there. The Hub's `probeHealth` moves to the shared service package, taking the
 * program it expects, its listen variable, and its default address.
 */
export function probeHealth(
  _context: Pick<ProbeContext, 'host' | 'signal'>,
): Promise<readonly ServiceDetail[]> {
  throw new Error('not implemented');
}

/** What the Agent tells Loom's service plugin. */
export const agentService: ServiceSettings = {
  environment: serviceEnvironment,
  label: serviceLabel,
  output: serviceOutput,
  probe: probeHealth,
  run: ['serve'],
};
