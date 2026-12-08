import type { RunIdentity } from '@handspike/api/identity.js';

import type { RecordedOperation, RunRecord, RunStore } from '../database/runs.js';

// Following a pushed run through the database the service writes (ADR-0031, ADR-0044): the
// command polls the Hub's record of the run, which the report path folds each status into.

/** How often the follower reads the run's record, in milliseconds. */
export const defaultFollowPollMs = 500;

export type FollowSettings = {
  /** Stops the follower only; the run goes on at the Node. */
  readonly signal: AbortSignal;
  readonly pollMs?: number;
  /** Called, in order, for each operation whose status or the Hub's time of it changed since the last poll. */
  readonly changed: (operation: RecordedOperation) => Promise<void>;
};

/** `ended`: the run's record has ended, or its push was refused or withdrawn. `stopped`: the signal aborted first. */
export type FollowResult = { readonly kind: 'ended' | 'stopped'; readonly record: RunRecord };

const settled = (record: RunRecord): boolean =>
  record.endedAt !== undefined || record.outcome === 'refused' || record.outcome === 'withdrawn';

// Resolves after `ms`, or at once when `signal` aborts.
function pause(ms: number, signal: AbortSignal): Promise<void> {
  // oxlint-disable-next-line promise/avoid-new -- a timer that an abort cuts short has no promise form.
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * Polls the record of `run` until it ends, reporting each operation's change of status once. An
 * operation still pending when first seen is not reported. Throws when the Hub holds no such run.
 */
export async function followRun(
  runs: Pick<RunStore, 'get'>,
  run: RunIdentity,
  { changed, pollMs = defaultFollowPollMs, signal }: FollowSettings,
): Promise<FollowResult> {
  const seen = new Map<string, string>();
  let first = true;
  for (;;) {
    const record = runs.get(run);
    if (record === undefined) {
      throw new Error(`The Hub holds no run ${run}.`);
    }
    for (const operation of record.operations) {
      const mark = `${operation.status} ${operation.statusAt}`;
      const before = seen.get(operation.id);
      seen.set(operation.id, mark);
      if (before !== mark && !(first && operation.status === 'pending')) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the changes are reported in order.
        await changed(operation);
      }
    }
    first = false;
    if (settled(record)) {
      return { kind: 'ended', record };
    }
    if (signal.aborted) {
      return { kind: 'stopped', record };
    }
    // oxlint-disable-next-line eslint/no-await-in-loop -- one poll after another.
    await pause(pollMs, signal);
  }
}
