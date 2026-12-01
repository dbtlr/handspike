import { EX_CONFIG, EX_USAGE, FatalError } from '@loomcli/core';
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

/**
 * The file a Loom unit writes the Agent's console output to, relative to the account's home. It
 * sits beside the default state folder, never inside it: Loom makes the output's folder with the
 * default mode, and the state folder must be the Agent's own, made at mode 0700.
 */
export const serviceOutput = '.local/state/handspike-agent.log';

/**
 * The variables an installed unit pins for `serve`, both always written. No other variable passes
 * from the installer.
 */
export const unitVariables = ['HANDSPIKE_AGENT_STATE', 'HANDSPIKE_AGENT_LISTEN'] as const;

export type UnitVariable = (typeof unitVariables)[number];

/** The kind of unit file: Loom's systemd user unit, or a launchd property list. */
export type UnitKind = 'launchd' | 'systemd';

/**
 * A unit file is installed but cannot be read, or does not set both `unitVariables`, so the values
 * it pins are unknown. The install changes nothing, rather than reset the pinned state folder.
 */
export class InstalledUnitUnreadableError extends FatalError {
  static override readonly code = 'installed-unit-unreadable';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string) {
    super(
      `The Agent's installed unit ${path} cannot be read, or does not set HANDSPIKE_AGENT_STATE and HANDSPIKE_AGENT_LISTEN. Fix or remove the file, then install again; pass the state folder explicitly if the Agent already keeps state.`,
    );
    this.name = 'InstalledUnitUnreadableError';
  }
}

/**
 * An installed unit's listen address names port 0, which picks a free port at random, so neither the
 * Hub nor `service status` could find the Agent.
 */
export class UnitListenPortError extends FatalError {
  static override readonly code = 'unit-listen-port';
  static override readonly exitCode = EX_USAGE;

  constructor(value: string) {
    super(
      `An installed Agent listens on a fixed port from 1 to 65535, and ${JSON.stringify(value)} names port 0.`,
    );
    this.name = 'UnitListenPortError';
  }
}

/**
 * The listen address an installed unit writes: `parseListen`'s address (`@handspike/service/listen.js`), which throws
 * `InvalidListenError` for one that is not host:port, with a port from 1 to 65535, else
 * `UnitListenPortError`. The LaunchDaemon's `--unit-listen` is checked the same way.
 */
export function parseUnitListen(_value: string): { hostname: string; port: number } {
  throw new Error('not implemented');
}

/**
 * The values of `unitVariables` an installed unit file sets, read from its text: the `Environment=`
 * lines Loom writes in a systemd unit, unquoted as Loom quotes them, or the `EnvironmentVariables`
 * dictionary of a launchd property list. Gives `undefined` for text it cannot read or that does not
 * set both; a caller installing over the file then throws `InstalledUnitUnreadableError`.
 */
export function installedUnitVariables(
  _text: string,
  _kind: UnitKind,
): Readonly<Record<UnitVariable, string>> | undefined {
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
 * The unit's environment, each key once, pinned so a reinstall never leaves the state behind. Loom
 * calls it while it renders the unit, before it writes or loads anything, so every throw below
 * leaves the installed unit as it was.
 *
 * - The installed unit, when its file exists, is read with `installedUnitVariables`; a file it
 *   cannot read throws `InstalledUnitUnreadableError`, naming the file.
 * - `HANDSPIKE_AGENT_STATE`: always set, as an absolute path. The installer's own value, made
 *   absolute from its working folder; else the value the installed unit already holds; else
 *   `defaultStateFolder(host.env, 'handspike-agent')` of `@handspike/service/state-folder.js`. The installer is the managed account, so its environment names
 *   that account's folders, and the installed unit is that account's own.
 * - `HANDSPIKE_AGENT_LISTEN`: always set. The installer's value; else the installed unit's; else
 *   `defaultListen`. The chosen value is checked with `parseUnitListen`, which throws for a bad
 *   address or port 0, so a pinned port 0 is refused too. Writing the default keeps the systemd
 *   manager's environment from deciding, and lets status ask where `serve` listens.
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
 *   at `state.unit` sets, never at the status caller's environment, and `unknown` with the reason
 *   when the unit cannot be read. It says
 *   so when a program other than the Agent answers there. It asks with `probeHealth` of
 *   `@handspike/service/health-probe.js`, naming the program it expects and the address to ask.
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
