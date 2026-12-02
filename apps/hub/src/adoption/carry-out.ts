import type { NodeIdentity, RunIdentity } from '@handspike/api/identity.js';
import { redacted, redactText, secretForms } from '@handspike/engine/capture/redact.js';
import type { Executor } from '@handspike/engine/executor/executor.js';
import { childPath } from '@handspike/engine/executor/path.js';
import type { Formula, Operation } from '@handspike/engine/formula/formula.js';
import { runOperations } from '@handspike/engine/formula/run.js';

import type {
  HubOperation,
  HubOperationEnd,
  HubRunRecord,
  HubRunStore,
} from '../database/hub-runs.js';

// Carries out a run the Hub carries out itself (ADR-0044's section on such runs). Each operation
// goes through its own executor, so the run is worked one operation at a time, in order, each
// through the engine's runner, which probes, checks, applies, verifies, and redacts it. Requirements
// and stopping are applied here, as the runner applies them within one call: an operation whose
// requirement did not complete is skipped, naming it, and a failed attended or barrier operation
// skips every operation not yet started.

/** One operation of a Hub run, with what it needs at the moment it starts. */
export type HubRunStep = {
  /** What the record holds of the operation. */
  readonly meta: HubOperation;
  /** The executor it goes through, opened when it starts. A throw fails the operation. */
  readonly executor: () => Promise<Executor>;
  /**
   * Its inputs, built when it starts, so they can hold what earlier operations found or made. A
   * throw fails the operation.
   */
  readonly inputs: (executor: Executor) => Promise<unknown>;
  /** Called once the operation completed, before the next one starts. A throw ends the run. */
  readonly completed?: () => Promise<void>;
};

export type HubRunContext = {
  readonly store: HubRunStore;
  readonly formulas: ReadonlyMap<string, Formula>;
  readonly now: () => string;
  /**
   * The secret values the run carries, read at each operation, so a value an earlier operation
   * made, such as a pairing's credentials, is redacted from every later detail.
   */
  readonly secrets: () => readonly string[];
  /** The backup folder's name under each executor's home, one per run. */
  readonly backupStamp: string;
};

/** Carries out the run and ends its record. Resolves with the record. */
export async function carryOutHubRun(
  context: HubRunContext,
  node: NodeIdentity,
  run: RunIdentity,
  steps: readonly HubRunStep[],
): Promise<HubRunRecord> {
  const { store } = context;
  store.record(
    node,
    run,
    steps.map((step) => step.meta),
    context.now(),
  );
  const ended = new Map<string, HubOperationEnd>();
  let stoppedBy: string | undefined;
  for (const step of steps) {
    const { meta } = step;
    const blocked = meta.requires.find((required) => ended.get(required) !== 'completed');
    if (stoppedBy !== undefined || blocked !== undefined) {
      const detail =
        stoppedBy === undefined
          ? `Not tried: it requires ${String(blocked)}, which did not complete.`
          : `Not tried: ${stoppedBy} failed, which stops the run.`;
      store.decided(run, meta.operation, 'skipped', detail, context.now());
      ended.set(meta.operation, 'skipped');
      continue;
    }
    store.working(run, meta.operation, context.now());
    // oxlint-disable-next-line eslint/no-await-in-loop -- operations go one at a time, in order.
    let result = await carryOutOne(context, step);
    if (result.status === 'completed' && step.completed !== undefined) {
      // What the Hub records of the operation's effect is part of it: the operation is completed
      // only once that is recorded too.
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop -- part of the same operation's turn.
        await step.completed();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = {
          detail: redactText(
            redactSecrets(
              `${result.detail}; then the Hub could not record it: ${message}`,
              context.secrets(),
            ),
          ),
          status: 'failed',
        };
      }
    }
    store.decided(run, meta.operation, result.status, result.detail, context.now());
    ended.set(meta.operation, result.status);
    if (result.status !== 'completed' && (meta.attended || meta.barrier)) {
      stoppedBy = meta.operation;
    }
  }
  store.end(run, context.now());
  const record = store.get(run);
  if (record === undefined) {
    throw new Error(`The Hub's record of run ${run} is gone.`);
  }
  return record;
}

// Carries out one operation through the runner, turning a throw before it into a failure.
async function carryOutOne(
  context: HubRunContext,
  step: HubRunStep,
): Promise<{ status: HubOperationEnd; detail: string }> {
  try {
    const executor = await step.executor();
    const operation: Operation = {
      attended: step.meta.attended,
      barrier: step.meta.barrier,
      formula: step.meta.formula,
      formulaVersion: step.meta.formulaVersion,
      id: step.meta.operation,
      inputs: await step.inputs(executor),
      // The requirements are applied above, across calls; within this call it stands alone.
      requires: [],
    };
    const [result] = await runOperations(
      {
        backupDir: childPath(
          executor.home,
          `.local/state/handspike/backups/${context.backupStamp}`,
        ),
        executor,
        formulas: context.formulas,
        secrets: context.secrets(),
        starting: async () => {},
      },
      [operation],
    );
    if (result === undefined) {
      return { detail: 'The runner gave no result.', status: 'failed' };
    }
    return { detail: result.detail, status: result.status };
  } catch (error) {
    // Redacted as the runner redacts a detail: the run's secrets by value, then as text.
    const message = error instanceof Error ? error.message : String(error);
    return { detail: redactText(redactSecrets(message, context.secrets())), status: 'failed' };
  }
}

/** Removes every form of each secret value from `text`, as the runner does for its detail. */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    // A value shorter than four characters would mangle what surrounds it, as in the runner.
    if (secret.length < 4) {
      continue;
    }
    for (const form of secretForms(secret)) {
      out = out.replaceAll(form, redacted(secret));
    }
  }
  return out;
}
