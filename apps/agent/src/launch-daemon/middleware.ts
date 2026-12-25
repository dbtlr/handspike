import { lstat, readFile } from 'node:fs/promises';

import type { Host, Middleware } from '@loomcli/core';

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
  installDaemon,
  readDaemon,
  resolveDaemonValues,
  RootWithoutDaemonError,
  requireDistributed,
  systemLayout,
  uninstallDaemon,
  watchDaemon,
} from './manage.js';
import type { DaemonLayout, DaemonRun, DaemonState, StatusRow } from './manage.js';
import type { launchDaemon } from './plugin.js';
import { routeServiceChild, serviceChildren } from './route.js';
import type { ServiceChild } from './route.js';
import { daemonFault } from './stability.js';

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
 *   `--format` does not change it. With `--check` it prints that report, then fails unless the
 *   daemon keeps running (`daemonFault`). For `loom-fallback` it warns,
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
    await ensureLingering(host, out);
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
      await continueChain();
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

// Carries the child out on the LaunchDaemon; Loom's child never runs.
async function onDaemon(
  { graph, host, out, ownOptions, request }: Context,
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
      if (request?.options.check !== true) {
        await printStatus(run, out, await readDaemon(run, serviceLabel));
        return;
      }
      const watched = await watchDaemon(run, serviceLabel);
      await printStatus(run, out, watched.state);
      const fault = daemonFault(serviceLabel, watched);
      if (fault !== undefined) {
        throw fault;
      }
      return;
    }
    default: {
      await controlDaemon(run, serviceLabel, child);
      await out.success(`${controlLines[child]} ${serviceLabel}.`);
    }
  }
}

async function printStatus(run: DaemonRun, out: Context['out'], state: DaemonState): Promise<void> {
  await out.print(await statusText(run, state, await daemonDetails(run, state)));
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
  details: readonly StatusRow[],
): Promise<string> {
  const output =
    state.account === undefined ? [] : [await outputRow(daemonLogFile(run, state.account))];
  const rows: readonly StatusRow[] = [
    ['unit', daemonFile(run, serviceLabel)],
    ...output,
    ...details,
  ];
  const column = Math.max(...rows.map(([name]) => name.length)) + 2;
  const summary = state.running
    ? `running${state.pid === undefined ? '' : ` (pid ${String(state.pid)})`}`
    : state.state;
  return [
    `${serviceLabel}: ${summary}`,
    ...rows.map(([name, value]) => `  ${name.padEnd(column)}${value}`),
  ].join('\n');
}

async function outputRow(path: string): Promise<StatusRow> {
  const file = await lstat(path).catch(() => undefined);
  return ['output', `${path}${file?.isFile() === true ? '' : ' (file missing)'}`];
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
