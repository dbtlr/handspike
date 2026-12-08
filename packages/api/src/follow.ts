import type { RecordedOperation, RunRecord } from './requests.js';

// Following a pushed run (ADR-0031, ADR-0044, ADR-0046): the follower polls the Hub's record of the
// run, which the report path folds each status into. The Hub's `node apply` reads the record from
// its database; the CLI's `apply` reads it through the run read.

/** Where the follower reads a run's record: `undefined` when the Hub holds no such run. */
export type RunReader<Run extends string> = {
  readonly get: (run: Run) => RunRecord | undefined | Promise<RunRecord | undefined>;
};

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
export async function followRun<Run extends string>(
  runs: RunReader<Run>,
  run: Run,
  { changed, pollMs = defaultFollowPollMs, signal }: FollowSettings,
): Promise<FollowResult> {
  const seen = new Map<string, string>();
  let first = true;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one poll after another.
    const record = await runs.get(run);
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
