import { lstat, readFile } from 'node:fs/promises';

import { FatalError } from '@loomcli/core';
import type { Host, Middleware } from '@loomcli/core';
import type { ServiceDetail } from '@loomcli/plugins/service';

import { RunsAsRootError } from '../serve-rules.js';
import {
  agentService,
  ensureLingering,
  installedUnitVariables,
  loomUnitPath,
  serviceEnvironment,
  serviceLabel,
} from '../service.js';
import {
  controlDaemon,
  daemonDetails,
  daemonFile,
  daemonLogFile,
  DaemonNeedsRootError,
  desktopSession,
  installDaemon,
  readDaemon,
  resolveDaemonValues,
  RootWithoutDaemonError,
  requireDistributed,
  systemLayout,
  uninstallDaemon,
} from './manage.js';
import type { DaemonLayout, DaemonRun, DaemonState } from './manage.js';
import type { launchDaemon } from './plugin.js';
import { routeServiceChild, serviceChildren } from './route.js';
import type { ServiceChild } from './route.js';

/**
 * Handles each `service` child before Loom's runs. Every other command goes straight on to Loom,
 * and so does a `service` child whose `request` is `null`, which means core holds an input fault,
 * so Loom reports the usage error; the middleware acts only on a validated request.
 *
 * - macOS: routes by `routeServiceChild`. For `daemon` it carries the child out with `./manage.ts`
 *   and does not continue the chain; `install` first refuses a build that is not distributed with
 *   `requireDistributed`, as Loom's install does. For `status` it prints the same text layout as
 *   Loom's status, with the daemon's file as the unit and `daemonDetails` as the rows. No JSON
 *   result exists for the daemon's status, since a middleware cannot call `out.results`, so
 *   `--format` does not change it. For `loom-fallback` it warns,
 *   naming the state folder `serviceEnvironment` pins, then continues. For a non-root `uninstall`
 *   it reads the login-session agent's pinned state folder with `installedUnitVariables` before
 *   continuing, and names it after Loom's child succeeds (see `routeServiceChild`); when that file is
 *   missing or cannot be read, it says it found no pinned folder and names none. For
 *   `needs-root` and `root-without-daemon` it throws.
 * - Linux: `install` as root, user ID 0, throws `RunsAsRootError`, the error `serve` gives, before
 *   Loom acts, since the unit would run the Agent as root. Otherwise it continues the chain, and
 *   after Loom's `install` succeeds runs `ensureLingering`.
 *
 * `layout` places the daemon's files; only a test states one other than `systemLayout`.
 */
export function daemonMiddleware(
  layout: DaemonLayout = systemLayout,
): Middleware<typeof launchDaemon> {
  return async (context) => {
    const { command, host, next: continueChain, request } = context;
    const child = serviceChildren.find((each) => each === command.path[1]);
    if (request === null || command.path[0] !== 'service' || child === undefined) {
      await continueChain();
      return;
    }
    if (host.platform === 'linux') {
      await onLinux(context, child);
      return;
    }
    if (host.platform === 'darwin') {
      await onMacOS(context, child, { host, layout, signal: context.signal });
      return;
    }
    await continueChain();
  };
}

type Context = Parameters<Middleware<typeof launchDaemon>>[0];

async function onLinux(
  { host, next: continueChain, out }: Context,
  child: ServiceChild,
): Promise<void> {
  if (child === 'install' && host.uid === 0) {
    throw new RunsAsRootError();
  }
  const outcome = await continueChain();
  if (child === 'install' && outcome === 'dispatched') {
    await ensureLingering(host, (message) => out.warn(message));
  }
}

async function onMacOS(context: Context, child: ServiceChild, run: DaemonRun): Promise<void> {
  const { host, next: continueChain, out } = context;
  const root = host.uid === 0;
  const daemonInstalled = await isPresent(daemonFile(run, serviceLabel));
  // Root reads nothing in a home: only the account itself looks for its login-session agent.
  const guiAgentInstalled = !root && (await isPresent(loomUnitPath(host)));
  const route = routeServiceChild({
    child,
    daemonInstalled,
    guiAgentInstalled,
    platform: host.platform,
    root,
  });
  switch (route) {
    case 'daemon': {
      await onDaemon(context, child, run);
      return;
    }
    case 'needs-root': {
      throw new DaemonNeedsRootError(child);
    }
    case 'root-without-daemon': {
      throw new RootWithoutDaemonError(child);
    }
    case 'loom-fallback': {
      const account = accountName(host);
      const pinned = serviceEnvironment(host);
      await out.warn(
        `The Agent is installed in ${account}'s login session, so it starts at login and stops at logout. To install it to start at boot, run ${moveCommand(account, pinned.HANDSPIKE_AGENT_STATE ?? '')}.`,
      );
      if (host.uid === undefined || (await desktopSession(run, host.uid))) {
        await continueChain();
        return;
      }
      await installForNextLogin(context, account, host.uid, pinned);
      return;
    }
    case 'loom': {
      if (child !== 'uninstall' || !guiAgentInstalled) {
        await continueChain();
        return;
      }
      const folder = await pinnedStateFolder(host);
      if ((await continueChain()) === 'dispatched') {
        const account = accountName(host);
        await out.info(
          folder === undefined
            ? `No pinned state folder was found in the removed login-session agent, so none is named. To run the Agent at boot, run ${moveCommand(account)}.`
            : `To run the Agent at boot with the state folder the removed login-session agent used, run ${moveCommand(account, folder)}.`,
        );
      }
      return;
    }
    default: {
      const exhaustive: never = route;
      throw new Error(`Unknown route ${String(exhaustive)}.`);
    }
  }
}

/**
 * `service install` without root for an account with no desktop session, so no `gui/<uid>` domain
 * for launchd to load the agent into. Loom's install writes and records the agent's file in
 * `~/Library/LaunchAgents`, then fails at `launchctl enable`, which needs that domain; launchd
 * loads the file itself at the account's next login. So the install succeeds once the file Loom
 * wrote pins the values `serviceEnvironment` chose, saying the Agent starts at the next login;
 * any other failure is Loom's own and is thrown as it is.
 *
 * Workaround for LM-s120: Loom 0.20 has no install-only mode and reports manager failures as
 * plain FatalErrors. Match only its missing-domain error for this job, failing closed if the
 * wording changes. A pre-existing file can pin the same values even when Loom refused to write it.
 */
async function installForNextLogin(
  { host, next: continueChain, out }: Context,
  account: string,
  uid: number,
  pinned: Readonly<Record<string, string>>,
): Promise<void> {
  try {
    await continueChain();
    return;
  } catch (error) {
    const target = `gui/${String(uid)}/${serviceLabel}`;
    const missingSession = (code: number) =>
      `launchctl enable ${target} exited with ${String(code)}. Run launchctl print ${target} to see why.`;
    if (
      !(error instanceof FatalError) ||
      (error.message !== missingSession(112) && error.message !== missingSession(125)) ||
      !(await writtenAsPinned(host, pinned))
    ) {
      throw error;
    }
  }
  await out.success(
    `Installed ${serviceLabel} in ${account}'s login session. ${account} has no desktop session, so the Agent starts at their next login.`,
  );
}

// Whether the login-session agent's file is there and pins the state folder and address chosen.
async function writtenAsPinned(
  host: Host,
  pinned: Readonly<Record<string, string>>,
): Promise<boolean> {
  let text: string;
  try {
    text = await readFile(loomUnitPath(host), 'utf8');
  } catch {
    return false;
  }
  const variables = installedUnitVariables(text, 'launchd');
  return (
    variables !== undefined &&
    variables.HANDSPIKE_AGENT_LISTEN === pinned.HANDSPIKE_AGENT_LISTEN &&
    variables.HANDSPIKE_AGENT_STATE === pinned.HANDSPIKE_AGENT_STATE
  );
}

// Carries the child out on the LaunchDaemon; Loom's child never runs.
async function onDaemon(
  { graph, host, out, ownOptions }: Context,
  child: ServiceChild,
  run: DaemonRun,
): Promise<void> {
  switch (child) {
    case 'install': {
      requireDistributed(graph.name, host);
      const [program, ...rest] = host.program;
      if (program === undefined) {
        throw new Error('The run names no program to install.');
      }
      const values = await resolveDaemonValues(run, {
        account: ownOptions.account,
        command: agentService.run,
        label: serviceLabel,
        program: [program, ...rest],
        unitListen: ownOptions['unit-listen'],
        unitProgram: ownOptions['unit-program'],
        unitState: ownOptions['unit-state'],
      });
      await installDaemon(run, values);
      await out.success(
        `Started ${serviceLabel} as a LaunchDaemon that runs as ${values.account}.`,
      );
      return;
    }
    case 'uninstall': {
      await uninstallDaemon(run, serviceLabel);
      await out.success(`Removed ${daemonFile(run, serviceLabel)}.`);
      return;
    }
    case 'status': {
      const state = await readDaemon(run, serviceLabel);
      const details = await daemonDetails(run, state);
      await out.print(await statusText(run, state, details));
      return;
    }
    default: {
      await controlDaemon(run, serviceLabel, child);
      await out.success(`${controlLines[child]} ${serviceLabel}.`);
    }
  }
}

const controlLines = { restart: 'Restarted', start: 'Started', stop: 'Stopped' } as const;

/**
 * The daemon's status in the same text layout as Loom's status, which a middleware prints itself
 * because it cannot call `out.results`; no JSON result exists for it. The layout is `<label>: <summary>`, then the unit, the
 * console output file, and each detail as rows indented by two spaces, the names padded to the
 * longest name and two more spaces.
 */
async function statusText(
  run: DaemonRun,
  state: DaemonState,
  details: readonly ServiceDetail[],
): Promise<string> {
  const output =
    state.account === undefined ? [] : [await outputRow(daemonLogFile(run, state.account))];
  const rows = [{ name: 'unit', value: daemonFile(run, serviceLabel) }, ...output, ...details];
  const column = Math.max(...rows.map(({ name }) => name.length)) + 2;
  const summary = state.running
    ? `running${state.pid === undefined ? '' : ` (pid ${String(state.pid)})`}`
    : state.state;
  return [
    `${serviceLabel}: ${summary}`,
    ...rows.map(({ name, value }) => `  ${name.padEnd(column)}${value}`),
  ].join('\n');
}

async function outputRow(path: string): Promise<ServiceDetail> {
  const file = await lstat(path).catch(() => undefined);
  return { name: 'output', value: `${path}${file?.isFile() === true ? '' : ' (file missing)'}` };
}

async function isPresent(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined)) !== undefined;
}

// The state folder the account's login-session agent pins, or `undefined` when its file is
// missing or cannot be read.
async function pinnedStateFolder(host: Host): Promise<string | undefined> {
  const text = await readFile(loomUnitPath(host), 'utf8').catch(() => undefined);
  return text === undefined
    ? undefined
    : installedUnitVariables(text, 'launchd')?.HANDSPIKE_AGENT_STATE;
}

// The running account's name, to show in a command the operator runs.
function accountName(host: Host): string {
  return host.env.USER ?? host.env.LOGNAME ?? '<account>';
}

function moveCommand(account: string, folder?: string): string {
  const state = folder === undefined ? '' : ` --unit-state ${shellWord(folder)}`;
  return `sudo handspike-agent service install --account ${shellWord(account)}${state}`;
}

// A word as a shell reads it back: as it is when it holds nothing special, else in single quotes.
function shellWord(word: string): string {
  return /^[\w%+,./:=@-]+$/u.test(word) ? word : `'${word.replaceAll("'", String.raw`'\''`)}'`;
}

export default daemonMiddleware();
