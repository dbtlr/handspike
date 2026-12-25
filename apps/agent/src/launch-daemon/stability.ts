import { escapeControlCharacters, FatalError } from '@loomcli/core';

import type { DaemonState } from './manage.js';

// Whether the daemon stays up, by the rule Loom's service plugin applies to the units it starts:
// the same process runs in two readings three seconds apart. Loom exports no part of its check, so
// the daemon, which Loom does not manage, has its own.

/** How long after a running reading the last one follows, as in Loom's check. */
const windowMs = 3000;

/**
 * How often, and how many times, to look for the first run of a job launchd has loaded and not yet
 * run: for ten seconds, as long as the Hub waits for a service it installed. Loom waits only for
 * its window.
 */
const firstRun = { looks: 40, pollMs: 250 };

/** The daemon as the last reading found it, and whether another process replaced the first. */
export type WatchedDaemon = {
  readonly state: DaemonState;
  readonly replaced: boolean;
};

/** The daemon does not run, or did not keep running through the check. */
export class DaemonNotRunningError extends FatalError {
  static override readonly code = 'daemon-not-running';

  constructor(message: string) {
    super(message);
    this.name = 'DaemonNotRunningError';
  }
}

type Read = () => Promise<DaemonState>;
type Wait = (milliseconds: number) => Promise<void>;

/**
 * Reads the daemon until it runs, when launchd has yet to run it for the first time, then waits and
 * reads it again. A daemon found stopped is not read twice.
 */
export async function watchReadings(read: Read, wait: Wait): Promise<WatchedDaemon> {
  const found = await read();
  const first = await readFirstRun(found, read, wait);
  if (!first.running) {
    return { replaced: false, state: first };
  }
  if (!found.running && ranBefore(first)) {
    return { replaced: true, state: first };
  }
  await wait(windowMs);
  const last = await read();
  const replaced = differ(first.pid, last.pid) || differ(first.runs, last.runs);
  return { replaced: last.running && replaced, state: last };
}

// The first reading after `state` in which launchd has run the job, or the last one it looked for.
async function readFirstRun(
  state: DaemonState,
  read: Read,
  wait: Wait,
  looks = firstRun.looks,
): Promise<DaemonState> {
  const awaited =
    state.loaded && !state.running && state.runs === 0 && state.lastExitCode === undefined;
  if (!awaited || looks === 0) {
    return state;
  }
  await wait(firstRun.pollMs);
  return readFirstRun(await read(), read, wait, looks - 1);
}

// Whether the running process is not the first one launchd ran.
const ranBefore = ({ lastExitCode, runs }: DaemonState): boolean =>
  (runs ?? 1) > 1 || lastExitCode !== undefined;

const differ = (before: number | undefined, after: number | undefined): boolean =>
  before !== undefined && after !== undefined && before !== after;

/** Why the daemon `label` fails the check, or `undefined` when it kept running. */
export function daemonFault(
  label: string,
  { replaced, state }: WatchedDaemon,
): DaemonNotRunningError | undefined {
  if (state.running && !replaced) {
    return undefined;
  }
  if (!state.loaded && state.state !== 'unknown') {
    return new DaemonNotRunningError(
      `${label} is ${state.state}. Run sudo handspike-agent service start to start it.`,
    );
  }
  const exited = state.lastExitCode === undefined ? '' : `exited with ${state.lastExitCode} and `;
  const outcome = replaced
    ? `${exited}restarted during the check`
    : `${exited}is not running: launchd gives its state as ${escapeControlCharacters(state.state)}`;
  return new DaemonNotRunningError(
    `${label} ${outcome}. Run launchctl print system/${label} to see why.`,
  );
}
