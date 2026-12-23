import type { RunIdentity } from '@handspike/api/identity.js';
import type { CaptureScope } from '@handspike/api/report.js';
import { operationPayload, operationPayloadSchema, runPayloadSchema } from '@handspike/api/run.js';
import { resolvePath } from '@handspike/engine/executor/executor.js';
import { settleInterruptedChange } from '@handspike/engine/executor/guarded.js';
import type { KeptThing } from '@handspike/engine/formula/drift.js';
import { previousKey } from '@handspike/engine/settings/hold.js';

import type { LocalLog } from '../state/log.js';
import { agentActivity } from './activity.js';

// What the Agent does at every start with the runs its log holds as accepted and not ended. The
// operations' inputs did not outlive the process that held them, so none of those runs goes on.

/** The detail of an operation the Agent fails at its start because its last entry is `working`. */
export const interruptedDetail =
  'The Agent stopped while the operation was working, or while it waited for the Hub to hold its working entry.';

/** The detail of an operation the Agent skips at its start because it had not tried it. */
export const stoppedAtStartDetail =
  'The run stopped when the Agent started again, before the Agent tried the operation.';

/**
 * Interrupts any unfinished independent attempts. Ends the operations of every run `log` holds
 * as accepted and not ended, and gives those runs in the order they were accepted, for their
 * `ended` entries. An operation whose last entry is
 * `working` gets `failed`, marked `interrupted`; one with no entry gets `skipped`. One already
 * ended keeps its status. Each run's `ended` entry is left to the caller, which appends it once the
 * capture of the check-in at start has logged what it found.
 */
export function settleRunsAtStart(log: LocalLog, occurredAt: string): readonly RunIdentity[] {
  const local = agentActivity(log);
  for (const { sequence } of log.unfinishedActivity()) {
    local.finish(
      { log: log.identity.identity, sequence },
      { event: 'interrupted', reason: 'The Agent restarted without recording an outcome.' },
      occurredAt,
    );
  }
  const runs: RunIdentity[] = [];
  for (const unended of log.unendedRuns()) {
    const entries = log.runEntries(unended);
    let accepted: readonly string[] | undefined;
    let run: RunIdentity | undefined;
    // The last status of each operation, by its identity.
    const last = new Map<string, string>();
    for (const entry of entries) {
      if (entry.kind === 'run') {
        const payload = runPayloadSchema.safeParse(entry.payload);
        if (payload.success && payload.data.event === 'accepted') {
          accepted ??= payload.data.operations;
          run ??= payload.data.run;
        }
      } else {
        const payload = operationPayloadSchema.safeParse(entry.payload);
        if (payload.success) {
          last.set(payload.data.operation, payload.data.status);
        }
      }
    }
    if (accepted === undefined || run === undefined) {
      continue;
    }
    for (const operation of accepted) {
      const status = last.get(operation);
      if (status === 'working') {
        log.append({
          kind: 'operation',
          occurredAt,
          payload: operationPayload(
            { interrupted: true, operation, run, status: 'failed' },
            interruptedDetail,
          ),
        });
      } else if (status === undefined) {
        log.append({
          kind: 'operation',
          occurredAt,
          payload: operationPayload({ operation, run, status: 'skipped' }, stoppedAtStartDetail),
        });
      }
    }
    runs.push(run);
  }
  return runs;
}

/**
 * Puts back each file that a crash left aside in the middle of its removal, before the first
 * capture reports it missing. It looks at the files and shared settings files in the capture
 * scope, and at the settings files the Agent still monitors, since a withdrawal edits a file the
 * scope no longer names. Each one put back is a warning, and so is one it cannot settle, which stays
 * as it is: the next change at that path refuses for the same reason.
 */
export async function restoreInterruptedFiles({
  home,
  kept,
  scope,
  warn,
}: {
  readonly home: string;
  readonly kept: readonly KeptThing[];
  readonly scope: CaptureScope | undefined;
  readonly warn: (message: string) => void;
}): Promise<void> {
  const paths = new Set([
    ...(scope?.files ?? []),
    ...(scope?.keys ?? []).map((key) => key.path),
    ...kept.flatMap((row) => previousKey(row)?.path ?? []),
  ]);
  for (const path of paths) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- two paths can reach one file through a link.
      if (await settleInterruptedChange(resolvePath({ home }, path))) {
        warn(`The Agent put back ${path}, which an interrupted change had moved aside.`);
      }
    } catch (error) {
      warn(
        `The Agent could not check ${path} for an interrupted change: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
