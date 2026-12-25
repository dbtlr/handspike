import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

import { syncDescriptor, syncFolder } from '@handspike/service/durable.js';
import {
  escapeControlCharacters,
  EX_CONFIG,
  EX_NOPERM,
  EX_NOUSER,
  EX_USAGE,
  FatalError,
} from '@loomcli/core';
import type { ChildExit, Host } from '@loomcli/core';

import { defaultListen } from '../serve-rules.js';
import {
  defaultAgentStateFolder,
  installedUnitVariables,
  InstalledUnitUnreadableError,
  loomUnitPath,
  parseUnitListen,
  probeUnitHealth,
  serviceLabel,
} from '../service.js';
import type { UnitVariable } from '../service.js';
import { errorCode } from '../state/file-system.js';
import {
  daemonLogFolder,
  daemonPlist,
  daemonTemporaryPrefix,
  launchDaemonsFolder,
  readPlist,
} from './plist.js';
import type { DaemonValues } from './plist.js';
import { daemonFault, watchReadings } from './stability.js';
import type { WatchedDaemon } from './stability.js';

// Installing, controlling, and reading the Agent's LaunchDaemon with `launchctl` in the `system`
// domain. Every change needs root; reading the job's state does not. Each call runs through
// `host.spawn`, so a test states what `launchctl` and `dscl` answer.

/** What a call needs from the run. */
export type DaemonRun = {
  readonly host: Host;
  readonly signal: AbortSignal;
  /** Where the job's file and its log folder go, and who owns them: `systemLayout` when omitted. */
  readonly layout?: DaemonLayout;
};

/**
 * The folders the daemon's files go in and the owner they are given. Only a test states another,
 * so that it writes inside its checkout as its own account.
 */
export type DaemonLayout = {
  readonly daemonsFolder: string;
  readonly logFolder: string;
  readonly owner: { readonly uid: number; readonly gid: number };
};

/** The real layout: `launchDaemonsFolder` and `daemonLogFolder`, owned by root and group `wheel`. */
export const systemLayout: DaemonLayout = {
  daemonsFolder: launchDaemonsFolder,
  logFolder: daemonLogFolder,
  owner: { gid: 0, uid: 0 },
};

const layoutOf = (run: DaemonRun): DaemonLayout => run.layout ?? systemLayout;

/** The job's file in the run's layout: `daemonPath(label)` in the real one. */
export function daemonFile(run: DaemonRun, label: string): string {
  return join(layoutOf(run).daemonsFolder, `${label}.plist`);
}

/** The account's log file in the run's layout: `daemonLogPath(account)` in the real one. */
export function daemonLogFile(run: DaemonRun, account: string): string {
  return join(layoutOf(run).logFolder, `${account}.log`);
}

/** An account the daemon may run as, from its directory record. */
export type Account = {
  readonly name: string;
  readonly uid: number;
  /** The account's primary group. */
  readonly gid: number;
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
  /** How many times launchd ran the job since it was loaded. */
  readonly runs?: number;
  /** The code the job's last process exited with, or 128 plus the signal that ended it. */
  readonly lastExitCode?: number;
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
 * `--account`, or named root itself. The daemon never runs as root.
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
    super(
      `The account ${account} does not exist on this Node, has no home folder, or has a directory record the Agent cannot use.`,
    );
    this.name = 'UnknownAccountError';
  }
}

/**
 * The account's login-session agent from Loom's plugin is loaded, so the daemon would run a second
 * Agent on the same state folder and address.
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
 * `daemonLogFolder` is already there and is a link, not a folder, owned by an account other than
 * root, or writable by the group or others, so the account could plant a link where launchd opens
 * the daemon's log.
 */
export class DaemonLogFolderError extends FatalError {
  static override readonly code = 'daemon-log-folder';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string) {
    super(
      `${path} must be a folder that root owns and only root may write, and it is not. Remove it, then install again.`,
    );
    this.name = 'DaemonLogFolderError';
  }
}

/**
 * The account's log file in `daemonLogFolder` is already there and is not a regular file the
 * account owns: a link, a folder, another kind of file, or a file another account owns.
 */
export class DaemonLogFileError extends FatalError {
  static override readonly code = 'daemon-log-file';
  static override readonly exitCode = EX_CONFIG;

  constructor(path: string, account: string) {
    super(
      `${path} must be a regular file that ${account} owns, and it is not. Remove it, then install again.`,
    );
    this.name = 'DaemonLogFileError';
  }
}

/**
 * Root ran a `service` child other than `install` where the daemon is not installed. Loom's child
 * would act on root's own login session, or, for `status`, read the managed account's unit file in
 * its home, which root never does.
 */
export class RootWithoutDaemonError extends FatalError {
  static override readonly code = 'root-without-daemon';
  static override readonly exitCode = EX_USAGE;

  constructor(child: string) {
    super(
      child === 'status'
        ? "No LaunchDaemon is installed for the Agent. Root reads nothing in an account's home, so run handspike-agent service status without sudo, as the account the Agent manages, to see its login-session agent."
        : `The Agent's LaunchDaemon is not installed, so as root handspike-agent service ${child} would act on root's own login session. Run it without sudo, as the account the Agent manages.`,
    );
    this.name = 'RootWithoutDaemonError';
  }
}

/**
 * `service install` ran from a build that is not distributed, so the job it installs would outlive
 * the build. The message copies the wording of Loom's own `serviceFromBuild`, which Loom's service
 * install gives (`requireDistributed` in `@loomcli/plugins`' service plugin), because Loom does not
 * export that message or its check. The copy goes once Loom's service plugin offers a LaunchDaemon
 * backend, which the Agent has asked Loom for.
 */
export class DaemonFromBuildError extends FatalError {
  static override readonly code = 'daemon-from-build';
  static override readonly exitCode = EX_USAGE;

  constructor(name: string, build: string) {
    const shown = escapeControlCharacters(name);
    super(
      `${shown} is ${build === 'development' ? 'a development build' : 'a source build'}, so it cannot install a service that would outlive it. Build it with loom build, then run the built ${shown} service install.`,
    );
    this.name = 'DaemonFromBuildError';
  }
}

/** Throws `DaemonFromBuildError` unless the run is a distributed build, as Loom's install does. */
export function requireDistributed(name: string, host: Host): void {
  const { build } = host.release;
  if (build !== 'distributed') {
    throw new DaemonFromBuildError(name, build);
  }
}

/** `launchctl` or `dscl` could not start, or answered with an exit it does not give for success. */
export class DaemonCallError extends FatalError {
  static override readonly code = 'daemon-call';
  static override readonly exitCode = EX_CONFIG;

  constructor(command: string, exit: ChildExit) {
    const outcome =
      exit.kind === 'exited'
        ? `exited with ${String(exit.code)}${firstLine(exit.stderr.text)}`
        : 'could not run';
    super(`${command} ${outcome}.`);
    this.name = 'DaemonCallError';
  }
}

function firstLine(text: string): string {
  const line = text.trim().split('\n')[0];
  return line === undefined || line === '' ? '' : `: ${line}`;
}

/** `--unit-state` is not an absolute path. Root has no working folder of the account to resolve it from. */
export class UnitStateNotAbsoluteError extends FatalError {
  static override readonly code = 'unit-state-not-absolute';
  static override readonly exitCode = EX_USAGE;

  constructor(value: string) {
    super(`--unit-state must be an absolute path, and ${JSON.stringify(value)} is not.`);
    this.name = 'UnitStateNotAbsoluteError';
  }
}

/**
 * `--unit-program` is not an absolute path, or names no regular file. Root has no working folder of
 * the account to resolve a relative path from, and a job whose program is missing never starts.
 */
export class UnitProgramError extends FatalError {
  static override readonly code = 'unit-program';
  static override readonly exitCode = EX_USAGE;

  constructor(reason: string) {
    super(`--unit-program ${reason}.`);
    this.name = 'UnitProgramError';
  }
}

/**
 * The account's record: its canonical name, user ID, primary group, and home from `dscl . -read
 * /Users/<name> RecordName UniqueID PrimaryGroupID NFSHomeDirectory`. `name` may be any of the
 * record's names, such as an alias; the canonical name is the first value of `RecordName`, and the
 * account is named by it from then on. Throws `UnknownAccountError` when it has no record, no
 * `RecordName`, a canonical name that fails the pattern the given name must meet, or a user ID,
 * primary group, or home that is missing, given twice, or malformed, and `DaemonAccountMissingError`
 * for root, user ID 0.
 */
export async function lookUpAccount(run: DaemonRun, name: string): Promise<Account> {
  if (!accountName.test(name)) {
    throw new UnknownAccountError(name);
  }
  const args = [
    '.',
    '-read',
    `/Users/${name}`,
    'RecordName',
    'UniqueID',
    'PrimaryGroupID',
    'NFSHomeDirectory',
  ];
  const exit = await call(run, 'dscl', args);
  if (exit.kind !== 'exited') {
    throw new DaemonCallError(['dscl', ...args].join(' '), exit);
  }
  if (exit.code !== 0) {
    throw new UnknownAccountError(name);
  }
  const record = dsclRecord(exit.stdout.text);
  const [canonical] = record.get('RecordName') ?? [];
  const uid = idOf(record.get('UniqueID'));
  const gid = idOf(record.get('PrimaryGroupID'));
  const [home, ...moreHomes] = record.get('NFSHomeDirectory') ?? [];
  if (
    canonical === undefined ||
    !accountName.test(canonical) ||
    uid === undefined ||
    gid === undefined ||
    home === undefined ||
    !isAbsolute(home) ||
    moreHomes.length > 0
  ) {
    throw new UnknownAccountError(name);
  }
  if (uid === 0) {
    throw new DaemonAccountMissingError();
  }
  return { gid, home, name: canonical, uid };
}

// The one numeric ID an attribute holds, or `undefined` when it holds none, several, or another value.
function idOf(values: readonly string[] | undefined): number | undefined {
  const [text, ...more] = values ?? [];
  return text !== undefined && more.length === 0 && /^\d+$/u.test(text) ? Number(text) : undefined;
}

// A name the directory could hold: no path separator, no leading dot, no space or control.
const accountName = /^[A-Za-z_][\w.-]*$/u;

// The attributes `dscl . -read` prints: `Name: value value`, or `Name:` with each value on its own
// line after it, indented by a space, when a value holds a space. An attribute printed twice keeps
// the values of both, so a repeated ID reads as two values, not as the last one.
function dsclRecord(text: string): Map<string, string[]> {
  const record = new Map<string, string[]>();
  let values: string[] | undefined;
  for (const line of text.split('\n')) {
    if (line.startsWith(' ')) {
      values?.push(line.slice(1));
      continue;
    }
    const attribute = /^(?<name>\S+?):(?: (?<inline>.*))?$/u.exec(line)?.groups;
    if (attribute?.name === undefined) {
      values = undefined;
      continue;
    }
    values = record.get(attribute.name) ?? [];
    values.push(...(attribute.inline === undefined ? [] : attribute.inline.split(' ')));
    record.set(attribute.name, values);
  }
  return record;
}

// Starts a program through the run's host and waits for it, its stderr captured for the error.
function call(run: DaemonRun, program: string, args: readonly string[]): Promise<ChildExit> {
  return run.host.spawn(program, args, { signal: run.signal }).exited;
}

// A `launchctl` call whose exit must be one of `accepted`; any other throws.
async function launchctl(
  run: DaemonRun,
  args: readonly string[],
  accepted: readonly number[] = [succeeded],
): Promise<number> {
  const exit = await call(run, 'launchctl', args);
  if (exit.kind !== 'exited' || !accepted.includes(exit.code)) {
    throw new DaemonCallError(['launchctl', ...args].join(' '), exit);
  }
  return exit.code;
}

// launchctl's exits: success, no such process, operation in progress, no such domain, no such job,
// and the domain does not support the action.
const succeeded = 0;
const noSuchProcess = 3;
const inProgress = 36;
const noSuchDomain = 112;
const notLoaded = 113;
const unsupported = 125;

/** How long to wait between asking whether a booted-out job is gone. */
const pollMs = 250;

const systemTarget = (label: string) => `system/${label}`;

async function isLoaded(run: DaemonRun, label: string): Promise<boolean> {
  return (
    (await launchctl(run, ['print', systemTarget(label)], [succeeded, notLoaded])) === succeeded
  );
}

// Boots the job out of the `system` domain and waits until launchd no longer lists it.
async function bootOut(run: DaemonRun, label: string): Promise<void> {
  await launchctl(
    run,
    ['bootout', systemTarget(label)],
    [succeeded, noSuchProcess, inProgress, notLoaded],
  );
  await waitUntilGone(run, label);
}

// Waits through the run's host, so a test spends no real time. A run's own host always has `wait`;
// skipping it would turn the start check into two readings of the same moment.
async function pause({ host, signal }: DaemonRun, milliseconds: number): Promise<void> {
  if (host.wait === undefined) {
    throw new Error('The host cannot wait.');
  }
  await host.wait(milliseconds, { signal });
}

async function waitUntilGone(run: DaemonRun, label: string): Promise<void> {
  if (!(await isLoaded(run, label))) {
    return;
  }
  await pause(run, pollMs);
  await waitUntilGone(run, label);
}

// Enables the job, then bootstraps it, as Loom's macOS install does for the gui domain, so a job
// someone disabled starts again instead of being refused.
async function bootstrap(run: DaemonRun, label: string): Promise<void> {
  await launchctl(run, ['enable', systemTarget(label)]);
  await launchctl(run, ['bootstrap', 'system', daemonFile(run, label)]);
}

function requireRoot(run: DaemonRun, child: string): void {
  if (run.host.uid !== 0) {
    throw new DaemonNeedsRootError(child);
  }
}

/**
 * Whether the account's login-session agent is loaded, from `launchctl print gui/<uid>/<label>`:
 * exit 0 is loaded; exit 113, no such job, is not, and neither is the exit for an account with no
 * login session, so no `gui/<uid>` domain: 125, "Domain does not support specified action", as
 * macOS 15 gives for an account that exists, or 112, no such domain, as it gives for a user ID with
 * no account. Any other exit throws. Root makes no file-system call under the account's
 * home, so it follows no link the account controls.
 *
 * `launchctl print` lists only loaded jobs, so a login-session agent that is installed but not
 * loaded, because the account is logged out or stopped it, goes unseen, and root cannot look for its
 * file in the account's home. Such an agent runs nothing now. When it loads at the account's next
 * login, the state folder's lock and the listen address would stop the Agent it starts only when
 * both match the daemon's, so `serve` stops it instead: the login-session agent's unit sets
 * `HANDSPIKE_AGENT_UNIT=login-session`, and `serve` started with it refuses to run while the
 * daemon's file exists (`serveAgent` in `../actions/serve.ts`). `service uninstall`, run as the
 * account, removes it.
 */
export async function guiAgentLoaded(
  run: DaemonRun,
  account: Account,
  label: string,
): Promise<boolean> {
  const code = await launchctl(
    run,
    ['print', `gui/${String(account.uid)}/${label}`],
    [succeeded, noSuchDomain, notLoaded, unsupported],
  );
  return code === succeeded;
}

/**
 * What `service install` as root was given: the running program, the command the job runs, and
 * the plugin's flags. The job runs `program` and then `command`, or `unitProgram` and then
 * `command` when `--unit-program` names another program.
 */
export type DaemonInstallRequest = {
  readonly label: string;
  /** The running program's words, such as the Agent binary's absolute path. */
  readonly program: readonly [string, ...string[]];
  /** The words of the command the job runs after the program, such as `serve`. */
  readonly command: readonly string[];
  readonly account: string | undefined;
  readonly unitListen: string | undefined;
  readonly unitState: string | undefined;
  readonly unitProgram: string | undefined;
};

/**
 * Resolves the job's values, checking everything before anything is touched, so a bad flag leaves
 * the working job as it was:
 *
 * 1. `--account`, through `lookUpAccount`. The job's `UserName`, `USER`, and `LOGNAME`, and its
 *    log file, are named by the canonical name it gives, even when `--account` is an alias.
 * 2. `--unit-listen`, through `parseUnitListen`, which throws for a bad address or port 0;
 *    `--unit-state` must be absolute, else `UnitStateNotAbsoluteError`; `--unit-program` must be
 *    absolute and name a regular file, following a link, else `UnitProgramError`.
 * 3. The installed job's file, when there is one, through `installedUnitVariables` and its
 *    `UserName`; a file it cannot read throws `InstalledUnitUnreadableError`, naming the file.
 *
 * `HANDSPIKE_AGENT_STATE` is `--unit-state`; else the installed job's, but only when that job runs
 * as the same account, by user ID, whatever name its `UserName` spells it with, since another
 * account's folder is not this one's; else
 * `defaultAgentStateFolder` of `../service.js` for the home in the account's record,
 * `<home>/.local/state/handspike-agent/state`. `HANDSPIKE_AGENT_LISTEN` is
 * `--unit-listen`; else the installed job's; else `defaultListen`, and the chosen value is checked
 * with `parseUnitListen` before anything is touched, so a pinned port 0 is refused too. Both are
 * always set. The job's words are `--unit-program` and the command's, else the running program's
 * and the command's, so root can install a job that runs another account's copy of the Agent
 * without running that copy itself.
 */
export async function resolveDaemonValues(
  run: DaemonRun,
  request: DaemonInstallRequest,
): Promise<DaemonValues> {
  if (request.account === undefined) {
    throw new DaemonAccountMissingError();
  }
  const account = await lookUpAccount(run, request.account);
  if (request.unitListen !== undefined) {
    parseUnitListen(request.unitListen);
  }
  if (request.unitState !== undefined && !isAbsolute(request.unitState)) {
    throw new UnitStateNotAbsoluteError(request.unitState);
  }
  if (request.unitProgram !== undefined) {
    await checkUnitProgram(request.unitProgram);
  }
  const installed = await installedJob(run, request.label);
  const sameAccount =
    installed !== undefined && (await sameAccountAs(run, account, installed.account));
  const state =
    request.unitState ??
    (sameAccount ? installed.variables.HANDSPIKE_AGENT_STATE : undefined) ??
    defaultAgentStateFolder({ HOME: account.home });
  const listen = request.unitListen ?? installed?.variables.HANDSPIKE_AGENT_LISTEN ?? defaultListen;
  parseUnitListen(listen);
  return {
    account: account.name,
    environment: [
      ['HANDSPIKE_AGENT_LISTEN', listen],
      ['HANDSPIKE_AGENT_STATE', state],
      ['HOME', account.home],
      ['LOGNAME', account.name],
      ['USER', account.name],
    ],
    home: account.home,
    label: request.label,
    words:
      request.unitProgram === undefined
        ? [...request.program, ...request.command]
        : [request.unitProgram, ...request.command],
  };
}

// Throws `UnitProgramError` unless `path` is absolute and names a regular file, following a link.
async function checkUnitProgram(path: string): Promise<void> {
  if (!isAbsolute(path)) {
    throw new UnitProgramError(`must be an absolute path, and ${JSON.stringify(path)} is not`);
  }
  let file;
  try {
    file = await stat(path);
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') {
      throw new UnitProgramError(
        `must name an existing file, and nothing is at ${JSON.stringify(path)}`,
      );
    }
    throw error;
  }
  if (!file.isFile()) {
    throw new UnitProgramError(`must name a file, and ${JSON.stringify(path)} is not one`);
  }
}

// Whether `name`, which may be another spelling, such as an alias, is `account`, by user ID. A name
// with no record, or root's, is not.
async function sameAccountAs(run: DaemonRun, account: Account, name: string): Promise<boolean> {
  if (name === account.name) {
    return true;
  }
  try {
    return (await lookUpAccount(run, name)).uid === account.uid;
  } catch (error) {
    if (error instanceof UnknownAccountError || error instanceof DaemonAccountMissingError) {
      return false;
    }
    throw error;
  }
}

/** What the installed job's file pins, and the account it runs as. */
type InstalledJob = {
  readonly variables: Readonly<Record<UnitVariable, string>>;
  readonly account: string;
};

// The installed job's pinned values, or `undefined` when no file is there; a file that cannot be
// read, or that does not set both variables and `UserName`, throws.
async function installedJob(run: DaemonRun, label: string): Promise<InstalledJob | undefined> {
  const path = daemonFile(run, label);
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return undefined;
    }
    throw new InstalledUnitUnreadableError(path);
  }
  const variables = installedUnitVariables(text, 'launchd');
  const account = userNameOf(text);
  if (variables === undefined || account === undefined) {
    throw new InstalledUnitUnreadableError(path);
  }
  return { account, variables };
}

function userNameOf(text: string): string | undefined {
  const plist = readPlist(text);
  const name = plist instanceof Map ? plist.get('UserName') : undefined;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Installs or reinstalls the job, root only, with values `resolveDaemonValues` checked:
 *
 * 1. Throws `DaemonNeedsRootError` when the process is not root, and `GuiAgentInstalledError` when
 *    `guiAgentLoaded` says the account's login-session agent is loaded.
 * 2. Makes `daemonLogFolder` owned by root and group `wheel`, mode 0755, refusing a folder already
 *    there that is a link, is owned by another account, or may be written by the group or others.
 *    Then makes the account's log file in it, `daemonLogPath(account)`, since launchd opens
 *    `StandardOutPath` as the job's `UserName`, which cannot create a file in a folder only root
 *    may write: the job would fail to start. The file is opened with `O_CREAT | O_EXCL |
 *    O_NOFOLLOW`, so it is never opened through a link, and given to the account and its primary
 *    group from its directory record at mode 0600; when that fails, the file it made is removed and
 *    the failure thrown. A file already there is kept as it is when it is a regular file the account
 *    owns; anything else, a link included, throws `DaemonLogFileError`.
 *    The account cannot replace the file with a link, because only root may write the folder.
 * 3. Removes the temporary files an earlier install left in `launchDaemonsFolder`, named by
 *    `daemonTemporaryPrefix`.
 * 4. Writes the job's file, owned by root and `wheel`, mode 0644 as launchd requires, through a new
 *    file named by `daemonTemporaryPrefix` and a random suffix, opened with `O_CREAT | O_EXCL`, and
 *    a rename. The temporary name does not end in `.plist`, so launchd never loads it at boot. A
 *    regular file already holding the same text, owned by root and `wheel` at mode 0644, is not
 *    rewritten; any other is. Either way `launchDaemonsFolder` is then flushed.
 * 5. Starts the job: when it is loaded, `launchctl bootout system/<label>`, waiting until launchd
 *    no longer lists it, then `launchctl bootstrap system <file>`; when it is not, the bootstrap
 *    alone. Each bootstrap follows `launchctl enable system/<label>`, so a job someone disabled is
 *    enabled again, not refused. A loaded job is always booted out, even when its file is unchanged, since an install
 *    interrupted after writing the file leaves a loaded job that still runs the old one.
 * 6. Throws `DaemonNotRunningError` unless the job then keeps running (`confirmStart`). The job
 *    stays installed, so launchd keeps trying it.
 *
 * The state folder named in `values.environment` is only a path here: the Agent makes it.
 */
export async function installDaemon(run: DaemonRun, values: DaemonValues): Promise<void> {
  requireRoot(run, 'install');
  const account = await lookUpAccount(run, values.account);
  if (await guiAgentLoaded(run, account, values.label)) {
    throw new GuiAgentInstalledError(values.account);
  }
  const text = daemonPlist(values);
  const layout = layoutOf(run);
  await prepareLogFolder(layout);
  await prepareLogFile(daemonLogFile(run, account.name), account);
  await removeLeftovers(layout, values.label);
  const platform = run.host.platform === 'darwin' ? 'darwin' : 'linux';
  await writeJob(layout, daemonFile(run, values.label), values.label, text, platform);
  if (await isLoaded(run, values.label)) {
    await bootOut(run, values.label);
  }
  await bootstrap(run, values.label);
  await confirmStart(run, values.label);
}

// Makes the log folder, or checks the one there, through a handle opened without following a
// link, and gives it to the layout's owner at mode 0755.
async function prepareLogFolder({ logFolder, owner }: DaemonLayout): Promise<void> {
  try {
    await mkdir(logFolder, { mode: 0o755 });
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
  }
  const handle = await open(
    logFolder,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  ).catch((error: unknown) => {
    const code = errorCode(error);
    throw code === 'ELOOP' || code === 'ENOTDIR' ? new DaemonLogFolderError(logFolder) : error;
  });
  try {
    const stats = await handle.stat();
    if (!stats.isDirectory() || stats.uid !== owner.uid || (stats.mode & 0o022) !== 0) {
      throw new DaemonLogFolderError(logFolder);
    }
    await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o755);
  } finally {
    await handle.close();
  }
}

// Makes the account's log file, given to the account at mode 0600, or checks the one there. A new
// file is made with `O_EXCL | O_NOFOLLOW`, so it is never opened through a link; one already there
// is only read with `lstat`, never opened, so nothing follows a link or opens another kind of file.
// When giving the new file to the account fails, the file is removed and that failure thrown, so no
// root-owned file is left for every later install to refuse; a file already there is never removed.
async function prepareLogFile(path: string, account: Account): Promise<void> {
  let handle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') {
      throw error;
    }
    const stats = await lstat(path);
    if (!stats.isFile() || stats.uid !== account.uid) {
      throw new DaemonLogFileError(path, account.name);
    }
    return;
  }
  try {
    await handle.chown(account.uid, account.gid);
    await handle.chmod(0o600);
  } catch (error) {
    // The file is removed even when closing it fails too, and the setup error is the one thrown,
    // so a root-owned file never blocks the next install.
    await handle.close().catch(() => undefined);
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
  await handle.close();
}

async function removeLeftovers({ daemonsFolder }: DaemonLayout, label: string): Promise<void> {
  const prefix = daemonTemporaryPrefix(label);
  const leftovers = (await readdir(daemonsFolder)).filter((name) => name.startsWith(prefix));
  await Promise.all(leftovers.map((name) => rm(join(daemonsFolder, name), { force: true })));
}

// Writes the job's file through a new temporary file and a rename, unless it is already a regular
// file holding `text`, owned by the layout's owner at mode 0644. Either way it then flushes the
// folder, so an install retried after a flush that failed does not report a rename that may not
// survive a power loss.
async function writeJob(
  layout: DaemonLayout,
  path: string,
  label: string,
  text: string,
  platform: NodeJS.Platform,
): Promise<void> {
  if (!(await holdsJob(path, layout.owner, text))) {
    await replaceJob(layout, path, label, text, platform);
  }
  // A full flush on macOS (`F_FULLFSYNC`), where a plain fsync leaves the rename in the drive's cache.
  syncFolder(layout.daemonsFolder, platform);
}

// Whether the file at `path` is a regular file holding `text`, owned by `owner` at mode 0644.
async function holdsJob(
  path: string,
  owner: DaemonLayout['owner'],
  text: string,
): Promise<boolean> {
  const current = await lstat(path).catch(() => undefined);
  return (
    current?.isFile() === true &&
    current.uid === owner.uid &&
    current.gid === owner.gid &&
    (current.mode & 0o7777) === 0o644 &&
    (await readFile(path, 'utf8')) === text
  );
}

// Puts `text` at `path` through a new temporary file, owned by the layout's owner at mode 0644, and a
// rename.
async function replaceJob(
  { daemonsFolder, owner }: DaemonLayout,
  path: string,
  label: string,
  text: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const temporary = join(daemonsFolder, `${daemonTemporaryPrefix(label)}${crypto.randomUUID()}`);
  const handle = await open(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o644,
  );
  try {
    await handle.writeFile(text);
    await handle.chown(owner.uid, owner.gid);
    await handle.chmod(0o644);
    syncDescriptor(handle.fd, platform);
  } catch (error) {
    await handle.close();
    await rm(temporary, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temporary, path);
}

/** Boots the job out of the `system` domain, waits until launchd no longer lists it, and removes its file. Root only. */
export async function uninstallDaemon(run: DaemonRun, label: string): Promise<void> {
  requireRoot(run, 'uninstall');
  await bootOut(run, label);
  await rm(daemonFile(run, label), { force: true });
}

/**
 * `start`, `stop`, and `restart` for an installed job, root only, as Loom's macOS backend does for
 * its agent: `stop` boots the job out (`launchctl bootout system/<label>`, waiting until launchd no
 * longer lists it), so `KeepAlive` cannot start it again during a reinstall, and the file stays;
 * `start` bootstraps it again (`launchctl enable system/<label>`, then `launchctl bootstrap system
 * <file>`), or kickstarts it when it is
 * still loaded; `restart` runs `kickstart -k system/<label>` on a loaded job and `start` on one that
 * is not. `start` and `restart` throw `DaemonNotRunningError` unless the job then keeps running
 * (`confirmStart`). A stopped job also starts again at the next boot, since its file stays in place.
 */
export async function controlDaemon(
  run: DaemonRun,
  label: string,
  verb: 'restart' | 'start' | 'stop',
): Promise<void> {
  requireRoot(run, verb);
  if (verb === 'stop') {
    await bootOut(run, label);
    return;
  }
  if (!(await isLoaded(run, label))) {
    await bootstrap(run, label);
  } else {
    const flags = verb === 'restart' ? ['-k'] : [];
    await launchctl(run, ['kickstart', ...flags, systemTarget(label)]);
  }
  await confirmStart(run, label);
}

// Throws unless the job launchd accepted keeps running.
async function confirmStart(run: DaemonRun, label: string): Promise<void> {
  const fault = daemonFault(label, await watchDaemon(run, label));
  if (fault !== undefined) {
    throw fault;
  }
}

/** Reads the job as `readDaemon` does until it is clear whether it keeps running (`watchReadings`). */
export async function watchDaemon(run: DaemonRun, label: string): Promise<WatchedDaemon> {
  return watchReadings(
    async () => readDaemon(run, label),
    async (milliseconds) => pause(run, milliseconds),
  );
}

/** Reads the job's state with `launchctl print system/<label>` and its file, neither of which needs root. */
export async function readDaemon(run: DaemonRun, label: string): Promise<DaemonState> {
  const path = daemonFile(run, label);
  const installed = (await lstat(path).catch(() => undefined)) !== undefined;
  const text = installed ? await readFile(path, 'utf8').catch(() => undefined) : undefined;
  const account = text === undefined ? undefined : userNameOf(text);
  const exit = await call(run, 'launchctl', ['print', systemTarget(label)]);
  const reading = readingOf(exit, installed);
  return {
    ...(account === undefined ? {} : { account }),
    installed,
    ...reading,
  };
}

type Reading = Omit<DaemonState, 'account' | 'installed'>;

function readingOf(exit: ChildExit, installed: boolean): Reading {
  if (exit.kind === 'exited' && exit.code === notLoaded) {
    return { loaded: false, running: false, state: installed ? 'not loaded' : 'not installed' };
  }
  if (exit.kind !== 'exited' || exit.code !== succeeded) {
    return { loaded: false, running: false, state: 'unknown' };
  }
  // The job's own members are the lines indented by one tab, such as `\tstate = running`.
  const members = new Map<string, string>();
  for (const line of exit.stdout.text.split('\n')) {
    const member = /^\t(?<name>[^\t=]+?) = (?<value>.*)$/u.exec(line)?.groups;
    if (member?.name !== undefined && member.value !== undefined && !members.has(member.name)) {
      members.set(member.name, member.value.trim());
    }
  }
  const state = members.get('state') ?? 'unknown';
  const pid = leadingNumber(members.get('pid'));
  const runs = leadingNumber(members.get('runs'));
  const lastExitCode = lastExitOf(members);
  return {
    loaded: true,
    running: state === 'running' || pid !== undefined,
    state,
    ...(pid === undefined ? {} : { pid }),
    ...(runs === undefined ? {} : { runs }),
    ...(lastExitCode === undefined ? {} : { lastExitCode }),
  };
}

// launchd names a code after its number, such as `78: EX_CONFIG`, and says `(never exited)` of a
// job that has not; it gives a signal as its name and number, such as `Killed: 9`.
function lastExitOf(members: ReadonlyMap<string, string>): number | undefined {
  const code = leadingNumber(members.get('last exit code'));
  const signal = /\d+$/u.exec(members.get('last terminating signal') ?? '')?.[0];
  return code ?? (signal === undefined ? undefined : 128 + Number(signal));
}

function leadingNumber(text: string | undefined): number | undefined {
  const digits = /^\d+/u.exec(text ?? '')?.[0];
  return digits === undefined ? undefined : Number(digits);
}

/** One row of the daemon's status: its name and its value. */
export type StatusRow = readonly [name: string, value: string];

/**
 * The rows `service status` adds for the daemon: the domain (`system`), the account it runs as, the
 * Agent's health asked at the `HANDSPIKE_AGENT_LISTEN` the installed job sets (see
 * `installedUnitVariables`), and, when the account's login-session agent is installed too, a
 * `conflict` row saying both are installed and that `handspike-agent service uninstall`, run as the
 * account, removes the login-session one. Run as the account, status finds the login-session agent
 * by its file in the account's own home; run as root, by `guiAgentLoaded`, so it sees a loaded one
 * only.
 */
export async function daemonDetails(
  run: DaemonRun,
  state: DaemonState,
): Promise<readonly StatusRow[]> {
  const health = await probeUnitHealth({
    kind: 'launchd',
    signal: run.signal,
    unit: daemonFile(run, serviceLabel),
  });
  const conflict = await guiConflict(run, state);
  const rows: readonly StatusRow[] = [
    ['domain', 'system'],
    ['account', state.account ?? 'unknown'],
    ['health', health],
  ];
  return conflict === undefined ? rows : [...rows, ['conflict', conflict]];
}

// The `conflict` row's text when the login-session agent is installed beside the daemon, or
// `undefined` when it is not. Root asks launchd, and reads nothing in the account's home.
async function guiConflict(run: DaemonRun, state: DaemonState): Promise<string | undefined> {
  const { host } = run;
  let account: string;
  if (host.uid === 0) {
    if (state.account === undefined) {
      return undefined;
    }
    account = state.account;
    try {
      const record = await lookUpAccount(run, account);
      if (!(await guiAgentLoaded(run, record, serviceLabel))) {
        return undefined;
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `unknown: whether ${account}'s login-session agent is loaded could not be read: ${reason}`;
    }
  } else {
    account = host.env.USER ?? state.account ?? 'the account';
    if ((await lstat(loomUnitPath(host)).catch(() => undefined)) === undefined) {
      return undefined;
    }
  }
  return `both the LaunchDaemon and ${account}'s login-session agent are installed. Run handspike-agent service uninstall as ${account}, without sudo, to remove the login-session one.`;
}
