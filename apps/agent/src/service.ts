import type { Host } from '@loomcli/core';
import type { ProbeContext, ServiceDetail, ServiceSettings } from '@loomcli/plugins/service';

// The Agent as a service of the platform, through Loom's service plugin: a systemd user unit on
// Linux, where lingering keeps it running after the account logs out, and on macOS a launchd agent
// in the console user's `gui/<uid>` domain. That macOS unit is the fallback: the Agent's own
// LaunchDaemon (`./launch-daemon/`) replaces it when `service install` runs as root.
//
// Loom's units are installed by the managed account itself, never by root, so everything here runs
// as that account.

/** The unit's reverse-DNS name, on both platforms and for the LaunchDaemon. */
export const serviceLabel = 'dev.handspike.agent';

/** The file a Loom unit writes the Agent's console output to, relative to the account's home. */
export const serviceOutput = '.local/state/handspike-agent/agent.log';

/** The variables an installed unit pins for `serve`. No other variable passes from the installer. */
export const unitVariables = ['HANDSPIKE_AGENT_STATE', 'HANDSPIKE_AGENT_LISTEN'] as const;

export type UnitVariable = (typeof unitVariables)[number];

/** The kind of unit file: Loom's systemd user unit, or a launchd property list. */
export type UnitKind = 'launchd' | 'systemd';

/**
 * The values of `unitVariables` an installed unit file sets, read from its text: the `Environment=`
 * lines Loom writes in a systemd unit, unquoted as Loom quotes them, or the `EnvironmentVariables`
 * dictionary of a launchd property list. A variable the unit does not set is absent. Text this
 * function cannot read gives no values, never an error.
 */
export function installedUnitVariables(
  _text: string,
  _kind: UnitKind,
): Partial<Record<UnitVariable, string>> {
  throw new Error('not implemented');
}

/**
 * Where Loom's plugin keeps this account's unit: `systemd/user/dev.handspike.agent.service` under
 * `XDG_CONFIG_HOME` or `~/.config` on Linux, and `~/Library/LaunchAgents/dev.handspike.agent.plist`
 * on macOS. Loom does not export its own function, so this repeats its rule; the Loom feature
 * request for a LaunchDaemon backend also asks for this one.
 */
export function loomUnitPath(_host: Pick<Host, 'env' | 'home' | 'platform'>): string {
  throw new Error('not implemented');
}

/**
 * The unit's environment, each key once, pinned so a reinstall never leaves the state behind:
 *
 * - `HANDSPIKE_AGENT_STATE`: always set, as an absolute path. The installer's own value, made
 *   absolute from its working folder; else the value the installed unit already holds; else
 *   `defaultStateFolder(host.env)`. The installer is the managed account, so its environment names
 *   that account's folders.
 * - `HANDSPIKE_AGENT_LISTEN`: the installer's value; else the installed unit's; else unset, so
 *   `serve` uses its default.
 * - On macOS, `HOME` from the installer's home, since launchd's agent may start without it. On
 *   Linux, none: the systemd user manager sets `HOME`, `USER`, and `LOGNAME` from the account's
 *   record for every user unit.
 *
 * `XDG_STATE_HOME` is never passed: the state folder is pinned instead.
 */
export function serviceEnvironment(_host: Host): Record<string, string> {
  throw new Error('not implemented');
}

/**
 * The rows `service status` adds under a Loom unit:
 *
 * - `health`: the running Agent's health, asked at the `HANDSPIKE_AGENT_LISTEN` the installed unit
 *   at `state.unit` sets, else at `defaultListen`, never at the status caller's environment. It says
 *   so when a program other than the Agent answers there. The Hub's `probeHealth` moves to the
 *   shared service package, taking the program it expects and the address to ask.
 * - `lingering`: on Linux, `on` or `off` from `loginctl show-user <uid> --property=Linger`, or
 *   `unknown` when it does not answer.
 */
export function probeService(
  _context: Pick<ProbeContext, 'host' | 'signal' | 'state'>,
): Promise<readonly ServiceDetail[]> {
  throw new Error('not implemented');
}

/**
 * After Loom's `service install` succeeds on Linux: reads `loginctl show-user <user>
 * --property=Linger`, and when lingering is off runs `loginctl enable-linger <user>`. When that
 * fails, the install still succeeds, and a warning says the Agent stops when the account logs out
 * and names `sudo loginctl enable-linger <user>` as the fix.
 */
export function ensureLingering(
  _host: Host,
  _warn: (message: string) => Promise<void>,
): Promise<void> {
  throw new Error('not implemented');
}

/** What the Agent tells Loom's service plugin. */
export const agentService: ServiceSettings = {
  environment: serviceEnvironment,
  label: serviceLabel,
  output: serviceOutput,
  probe: probeService,
  run: ['serve'],
};
