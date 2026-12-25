import { lstatSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { probeHealth } from '@handspike/service/health-probe.js';
import { agentStateFolder, defaultStateFolder } from '@handspike/service/state-folder.js';
import { EX_CONFIG, EX_USAGE, FatalError } from '@loomcli/core';
import type { Host } from '@loomcli/core';
import type { ServiceSettings, StatusContext } from '@loomcli/plugins/service';

import { readPlist } from './launch-daemon/plist.js';
import {
  defaultListen,
  loginSessionUnit,
  parseAgentListen,
  unitMarkerVariable,
} from './serve-rules.js';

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
 * The file a Loom unit writes the Agent's console output to, relative to the account's home, so
 * always under `<home>/.local/state`, whatever `XDG_STATE_HOME` says. With `XDG_STATE_HOME` unset
 * it sits beside the Agent's application folder `.local/state/handspike-agent/`; with it set, the
 * application folder and the state folder are under `XDG_STATE_HOME` and the file is not beside
 * them. Either way it is never inside the state folder: Loom makes the output's folder with the
 * default mode, and the state folder must be the Agent's own, made at mode 0700. It is a file, so
 * it never meets a folder Loom names for the Agent (see `./state/folder.ts`).
 */
export const serviceOutput = '.local/state/handspike-agent.log';

/**
 * The state folder the Agent keeps its state in when none is named: `state` inside the Agent's
 * application folder, `defaultStateFolder` of `@handspike/service/state-folder.js` for
 * `handspike-agent`, so `<XDG_STATE_HOME>/handspike-agent/state`, else
 * `<HOME>/.local/state/handspike-agent/state`. It is a folder of its own, never the application
 * folder itself, because on Linux Loom keeps its install record in that folder and makes it with
 * the default mode (see `./state/folder.ts`). Throws `NoStateFolderError`, naming `option`, the way
 * to name the folder instead, `--state` by default, when neither variable is usable.
 */
export function defaultAgentStateFolder(
  env: Readonly<Record<string, string | undefined>>,
  option = '--state',
): string {
  return defaultStateFolder(env, { folder: agentStateFolder, option });
}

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
 * The listen address an installed unit writes: `parseAgentListen`'s address (`./serve-rules.ts`),
 * which throws `InvalidListenError` for one that is not host:port and `ListenNotLoopbackError` for
 * one that is not a loopback address, with a port from 1 to 65535, else `UnitListenPortError`. The
 * LaunchDaemon's `--unit-listen` is checked the same way, so no unit is installed that `serve`
 * would refuse.
 */
export function parseUnitListen(value: string): { hostname: string; port: number } {
  const address = parseAgentListen(value);
  if (address.port === 0) {
    throw new UnitListenPortError(value);
  }
  return address;
}

/**
 * The values of `unitVariables` an installed unit file sets, read from its text: the `Environment=`
 * lines Loom writes in a systemd unit, unquoted as Loom quotes them, or the `EnvironmentVariables`
 * dictionary of a launchd property list. Gives `undefined` for text it cannot read or that does not
 * set both; a caller installing over the file then throws `InstalledUnitUnreadableError`.
 */
export function installedUnitVariables(
  text: string,
  kind: UnitKind,
): Readonly<Record<UnitVariable, string>> | undefined {
  const variables = kind === 'systemd' ? systemdVariables(text) : launchdVariables(text);
  const state = variables?.get('HANDSPIKE_AGENT_STATE');
  const listen = variables?.get('HANDSPIKE_AGENT_LISTEN');
  return state === undefined || listen === undefined
    ? undefined
    : { HANDSPIKE_AGENT_LISTEN: listen, HANDSPIKE_AGENT_STATE: state };
}

// The `Environment=` lines of a systemd unit, each one quoted assignment as Loom writes it. A later
// line for a name wins, as it does for systemd.
function systemdVariables(text: string): Map<string, string> | undefined {
  const variables = new Map<string, string>();
  for (const line of text.split('\n').filter((each) => each.startsWith('Environment='))) {
    const quoted = /^Environment="((?:[^"%\\]|\\[\\"nrt]|%%)*)"$/u.exec(line)?.[1];
    if (quoted === undefined) {
      return undefined;
    }
    const assignment = quoted.replaceAll(
      /\\(.)|%%/gu,
      (_whole, escaped: string | undefined) => systemdEscapes[escaped ?? '%'] ?? '%',
    );
    const equals = assignment.indexOf('=');
    if (equals <= 0) {
      return undefined;
    }
    variables.set(assignment.slice(0, equals), assignment.slice(equals + 1));
  }
  return variables;
}

const systemdEscapes: Readonly<Record<string, string>> = {
  '"': '"',
  '\\': '\\',
  n: '\n',
  r: '\r',
  t: '\t',
};

// The string values of a launchd property list's `EnvironmentVariables` dictionary.
function launchdVariables(text: string): Map<string, string> | undefined {
  const plist = readPlist(text);
  const environment = plist instanceof Map ? plist.get('EnvironmentVariables') : undefined;
  if (!(environment instanceof Map)) {
    return undefined;
  }
  const variables = new Map<string, string>();
  for (const [name, value] of environment) {
    if (typeof value === 'string') {
      variables.set(name, value);
    }
  }
  return variables;
}

/** The kind of unit file on a platform: a launchd property list on macOS, a systemd unit elsewhere. */
export function unitKindOf(platform: string): UnitKind {
  return platform === 'darwin' ? 'launchd' : 'systemd';
}

/**
 * Where Loom's plugin keeps this account's unit: `systemd/user/dev.handspike.agent.service` under
 * `XDG_CONFIG_HOME` or `~/.config` on Linux, and `~/Library/LaunchAgents/dev.handspike.agent.plist`
 * on macOS. Loom does not export its own function, so this repeats its rule; the Loom feature
 * request for a LaunchDaemon backend also asks for this one.
 */
export function loomUnitPath(host: Pick<Host, 'env' | 'home' | 'platform'>): string {
  if (host.platform === 'darwin') {
    return join(host.home, 'Library', 'LaunchAgents', `${serviceLabel}.plist`);
  }
  const configured = host.env.XDG_CONFIG_HOME;
  const config =
    configured !== undefined && isAbsolute(configured) ? configured : join(host.home, '.config');
  return join(config, 'systemd', 'user', `${serviceLabel}.service`);
}

// The installer's own value of a variable, when it sets one that is not empty.
function given(host: Pick<Host, 'env'>, name: UnitVariable): string | undefined {
  const value = host.env[name];
  return value === undefined || value === '' ? undefined : value;
}

// The values the account's installed Loom unit pins, or `undefined` when no file is there. Loom
// calls `environment` synchronously, so the file is read synchronously.
function installedLoomUnit(host: Host): Readonly<Record<UnitVariable, string>> | undefined {
  const path = loomUnitPath(host);
  let text: string;
  try {
    // oxlint-disable-next-line node/no-sync -- Loom calls `environment` synchronously.
    if (lstatSync(path, { throwIfNoEntry: false }) === undefined) {
      return undefined;
    }
    // oxlint-disable-next-line node/no-sync -- Loom calls `environment` synchronously.
    text = readFileSync(path, 'utf8');
  } catch {
    throw new InstalledUnitUnreadableError(path);
  }
  const variables = installedUnitVariables(text, unitKindOf(host.platform));
  if (variables === undefined) {
    throw new InstalledUnitUnreadableError(path);
  }
  return variables;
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
 *   `defaultAgentStateFolder(host.env, 'HANDSPIKE_AGENT_STATE')`, which throws `NoStateFolderError`
 *   naming that variable, as `service install` has no `--state`. The installer is the managed
 *   account, so its environment names that account's folders, and the installed unit is that
 *   account's own.
 * - `HANDSPIKE_AGENT_LISTEN`: always set. The installer's value; else the installed unit's; else
 *   `defaultListen`. The chosen value is checked with `parseUnitListen`, which throws for a bad
 *   address or port 0, so a pinned port 0 is refused too. Writing the default keeps the systemd
 *   manager's environment from deciding, and lets status ask where `serve` listens.
 * - On macOS, `HOME` from the installer's home, since launchd's agent may start without it, and
 *   `HANDSPIKE_AGENT_UNIT=login-session` (`unitMarkerVariable` and `loginSessionUnit` of
 *   `./serve-rules.ts`), with which `serve` refuses to run while the LaunchDaemon is installed. On
 *   Linux, neither: the systemd user manager sets `HOME`, `USER`, and `LOGNAME` from the account's
 *   record for every user unit, and Linux has no LaunchDaemon.
 *
 * `XDG_STATE_HOME` is never passed: the state folder is pinned instead.
 */
export function serviceEnvironment(host: Host): Record<string, string> {
  const installed = installedLoomUnit(host);
  const state = given(host, 'HANDSPIKE_AGENT_STATE');
  const listen =
    given(host, 'HANDSPIKE_AGENT_LISTEN') ?? installed?.HANDSPIKE_AGENT_LISTEN ?? defaultListen;
  parseUnitListen(listen);
  return {
    HANDSPIKE_AGENT_LISTEN: listen,
    HANDSPIKE_AGENT_STATE:
      state === undefined
        ? (installed?.HANDSPIKE_AGENT_STATE ??
          defaultAgentStateFolder(host.env, 'HANDSPIKE_AGENT_STATE'))
        : resolve(host.cwd, state),
    ...(host.platform === 'darwin'
      ? { HOME: host.home, [unitMarkerVariable]: loginSessionUnit }
      : {}),
  };
}

/**
 * The members `service status` adds for a Loom unit, which its text shows as rows:
 *
 * - `health`: the running Agent's health, asked at the `HANDSPIKE_AGENT_LISTEN` the installed unit
 *   at `result.unit` sets, never at the status caller's environment, and `unknown` with the reason
 *   when the unit cannot be read. It says
 *   so when a program other than the Agent answers there. It asks with `probeHealth` of
 *   `@handspike/service/health-probe.js`, naming the program it expects and the address to ask.
 * - `lingering`: on Linux, `on`, `off` with what that means, or `unknown` when logind did not say.
 *   It asks logind itself: Loom 0.22.0 reports no session on Linux, since `loginctl` prints nothing
 *   for the `--property=State,Linger` it asks with. Once LM-s174 ships, read `result.session`.
 */
export async function probeService({
  host,
  result,
  signal,
}: Pick<StatusContext, 'host' | 'result' | 'signal'>): Promise<{
  readonly health: string;
  readonly lingering?: string;
}> {
  const health = await probeUnitHealth({
    kind: unitKindOf(host.platform),
    signal,
    unit: result.unit,
  });
  if (host.platform !== 'linux') {
    return { health };
  }
  const linger =
    host.uid === undefined ? undefined : await readLinger(host, String(host.uid), signal);
  return { health, lingering: linger === undefined ? 'unknown' : lingerTexts[linger] };
}

/**
 * The `health` text for an installed unit: the Agent's health asked at the `HANDSPIKE_AGENT_LISTEN`
 * the unit file sets, or `unknown` with the reason when the file cannot be read or sets none.
 */
export async function probeUnitHealth({
  kind,
  signal,
  unit,
}: {
  readonly kind: UnitKind;
  readonly signal: AbortSignal;
  /** The unit file's path. */
  readonly unit: string;
}): Promise<string> {
  let text: string | undefined;
  try {
    text = await readFile(unit, 'utf8');
  } catch {
    text = undefined;
  }
  const variables = text === undefined ? undefined : installedUnitVariables(text, kind);
  if (variables === undefined) {
    return `unknown: ${unit} cannot be read, or does not set HANDSPIKE_AGENT_LISTEN and HANDSPIKE_AGENT_STATE`;
  }
  return probeHealth({ listen: variables.HANDSPIKE_AGENT_LISTEN, program: 'agent', signal });
}

const lingerTexts = {
  no: 'off: the Agent stops when the account logs out. Run loginctl enable-linger to keep it running.',
  yes: 'on',
} as const;

/** How long a `loginctl` call may take before it counts as no answer. */
const loginctlLimitMs = 5000;

// What `loginctl show-user <user> --property=Linger` says, or `undefined` when it does not answer.
async function readLinger(
  host: Host,
  user: string,
  signal?: AbortSignal,
): Promise<'no' | 'yes' | undefined> {
  const exit = await loginctl(host, ['show-user', user, '--property=Linger'], signal);
  if (exit.kind !== 'exited' || exit.code !== 0) {
    return undefined;
  }
  const linger = /^Linger=(yes|no)$/mu.exec(exit.stdout.text)?.[1];
  return linger === 'yes' || linger === 'no' ? linger : undefined;
}

function loginctl(host: Host, args: readonly string[], signal?: AbortSignal) {
  const limit = AbortSignal.timeout(loginctlLimitMs);
  return host.spawn('loginctl', args, {
    signal: signal === undefined ? limit : AbortSignal.any([signal, limit]),
    stderr: 'ignore',
  }).exited;
}

/**
 * After Loom's `service install` succeeds on Linux: reads `loginctl show-user <user>
 * --property=Linger`, and when lingering is off runs `loginctl enable-linger <user>` and says so.
 * When that fails, the install still succeeds, and a warning says the Agent stops when the account logs out
 * and names `sudo loginctl enable-linger <user>` as the fix.
 */
export async function ensureLingering(
  host: Host,
  out: {
    readonly info: (message: string) => Promise<void>;
    readonly warn: (message: string) => Promise<void>;
  },
): Promise<void> {
  const user = host.uid === undefined ? (host.env.USER ?? '') : String(host.uid);
  if ((await readLinger(host, user)) === 'yes') {
    return;
  }
  const exit = await loginctl(host, ['enable-linger', user]);
  if (exit.kind === 'exited' && exit.code === 0) {
    await out.info(
      `Turned lingering on for user ${user}, so the Agent keeps running when the account logs out.`,
    );
    return;
  }
  await out.warn(
    `Lingering is off for user ${user} and could not be turned on, so the Agent stops when the account logs out. Run sudo loginctl enable-linger ${user} to keep it running.`,
  );
}

/** What the Agent tells Loom's service plugin. */
export const agentService: ServiceSettings = {
  environment: serviceEnvironment,
  label: serviceLabel,
  output: serviceOutput,
  run: ['serve'],
  status: probeService,
};
