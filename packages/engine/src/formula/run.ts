import type { Executor } from '../executor/executor.js';
import type { Formula, Operation, OperationResult } from './formula.js';

export type RunContext = {
  executor: Executor;
  /** The formulas this Agent holds, by name. */
  formulas: ReadonlyMap<string, Formula>;
  /** Where files this run replaces or deletes are copied first: `~/.local/state/handspike/backups/<stamp>`. */
  backupDir: string;
  /**
   * The secret values delivered for this Node (ADR-0009). Each is removed wherever it appears in a
   * result. Empty until the Hub delivers secrets.
   */
  secrets: readonly string[];
  /**
   * Called before each operation starts, with its id and redacted description, so the operator
   * sees long installs progress. A call that throws fails that operation, and the run carries on.
   */
  starting(id: string, description: string): Promise<void>;
};

/**
 * Carries out a run's operations through their formulas (ADR-0031, ADR-0032), and resolves one
 * result for each, in the order the operations were given.
 *
 * - The plan as given: operations that share an id all fail, naming the id. An operation that
 *   requires an id the run does not hold fails, naming it. Operations whose requirements form a
 *   cycle fail, naming the cycle.
 * - Order: an operation starts once every operation it requires has completed. Among the ones
 *   ready to start, the one given first goes first.
 * - Failure: an operation that requires one that failed or was skipped is skipped, and its detail
 *   names that operation. Operations that do not depend on it carry on.
 * - Each operation: an unknown formula, inputs its schema rejects, a probe that finds an unknown
 *   shape, an apply that fails, a verify whose check still fails, or a formula that throws, each
 *   fails it, and nothing more of it runs. A check that holds completes it with nothing applied.
 * - Batching: when the operation about to start names a formula with `applyMany`, every other
 *   operation of that formula that is ready at that moment starts with it, ahead of operations of
 *   other formulas given before them. Each is probed and checked; those that need a change are
 *   applied in one `applyMany`, and each is verified on its own, whatever `applyMany` reported
 *   or threw. Operations that become ready during the batch wait for the next pick.
 * - Backups: `backup` never overwrites what it saved earlier in the run (see `FormulaContext`).
 * - Memos are forgotten after every apply, whether it succeeded, failed, or threw.
 * - Redaction (ADR-0028, ADR-0031): the inputs and what the probe found are redacted as
 *   structure, as capture redacts by key, before anything is made from them: `describe` gets the
 *   redacted inputs, and findings become text only after. Every value in `secrets`, and every
 *   value structural redaction removed from the inputs, is then removed from each string of the
 *   structure and from every description and detail, which are also redacted as text. A value
 *   shorter than four characters is not removed as text, since it would mangle what surrounds it.
 *   An operation whose id holds a value in `secrets` fails, and its result's id is redacted.
 *
 * Barriers, attended operations, operations held for another executor, and runs queued behind
 * each other belong to the Agent's service (HSPK-38), not to this function.
 */
export declare function runOperations(
  ctx: RunContext,
  ops: readonly Operation[],
): Promise<OperationResult[]>;

/**
 * Combines the operations of every selected planner into one run (ADR-0031), replacing hq's
 * `mergeOperations`. Operations with the same id and equal inputs become one, with their
 * `requires` joined; the same id with different inputs is a planning error, thrown. A required id
 * that no planner produced is dropped when its owning planner reported it already true (in
 * `satisfied`) or was not selected (its formula is in `unselected`); any other is a planning
 * error, thrown, so a misspelled prerequisite never opens its gate. The order is the order given.
 */
export declare function combineOperations(
  ops: readonly Operation[],
  satisfied: ReadonlySet<string>,
  unselected: ReadonlySet<string>,
): Operation[];
