import { escapeControlCharacters, FatalError } from '@loomcli/core';

import type { DaemonState } from './manage.js';

// Whether the daemon stays up, by the rule Loom's service plugin applies to the units it starts:
// the same process runs in two readings three seconds apart. Loom exports no part of its check, so
// the daemon, which Loom does not manage, has its own.

/** How long after the first reading the second one follows, as in Loom's check. */
const windowMs = 3000;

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

/**
 * Reads the daemon, and when it runs, or launchd has yet to run it for the first time, waits and
 * reads it again. A daemon found stopped is not read twice.
 */
export async function watchReadings(
  read: () => Promise<DaemonState>,
  wait: (milliseconds: number) => Promise<void>,
): Promise<WatchedDaemon> {
  const first = await read();
  const awaitsFirstRun = first.loaded && first.runs === 0 && first.lastExitCode === undefined;
  if (!first.running && !awaitsFirstRun) {
    return { replaced: false, state: first };
  }
  await wait(windowMs);
  const last = await read();
  return { replaced: last.running && wasReplaced(first, last), state: last };
}

// Whether the process in `last` is not the one in `first`, or, when `first` had none, not the first
// one launchd ran.
function wasReplaced(first: DaemonState, last: DaemonState): boolean {
  if (!first.running) {
    return (last.runs ?? 1) > 1 || last.lastExitCode !== undefined;
  }
  return differ(first.pid, last.pid) || differ(first.runs, last.runs);
}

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
