import { isDeepStrictEqual } from 'node:util';

import { redacted, redactString, redactText, redactValue, secretForms } from '../capture/redact.js';
import { createBackup } from '../executor/backup.js';
import { OutcomeUnknownError } from '../executor/bounded.js';
import type { Executor } from '../executor/executor.js';
import { NeedsSudoError } from '../executor/sudo.js';
import { keep } from './drift.js';
import type { Kept } from './drift.js';
import type { Applied, Formula, FormulaContext, Operation, OperationResult } from './formula.js';

/**
 * Thrown from `RunContext.starting` to end the run: the operation about to start and every one not
 * yet started are skipped, each with this message as its detail.
 */
export class RunEndedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RunEndedError';
  }
}

export type RunContext = {
  previous?: FormulaContext['previous'];
  executor: Executor;
  /** The formulas this Agent holds, by name. */
  formulas: ReadonlyMap<string, Formula>;
  /** Where files this run replaces or deletes are copied first: `~/.local/state/handspike/backups/<stamp>`. */
  backupDir: string;
  /**
   * The secret values delivered for this Node. Each is removed wherever it appears in a
   * result. Empty until the Hub delivers secrets.
   */
  secrets: readonly string[];
  /**
   * Called before each operation starts, with its id, its redacted description, and its index in
   * the list given, so the operator sees long installs progress. A call that throws fails that
   * operation, and the run carries on, except that a `RunEndedError` ends the run.
   */
  starting(id: string, description: string, index: number): Promise<void>;
  /** A network barrier surrounds the write and its verification, never an already satisfied probe. */
  beforeChange?(index: number): Promise<void>;
  afterChange?(index: number): Promise<void>;
  /**
   * Called with each operation's result and its index in the list given as soon as it is decided,
   * once per operation, in the order the run decided them, so a status reaches whoever watches
   * before the run ends. The index names the operation where its redacted id cannot. A throw ends
   * the whole run with that error: the caller can no longer record what happens. `kept` is what
   * the operation leaves for its thing's desired state: what `keep` gives for a
   * completed operation, and `none` for one that failed or was skipped.
   */
  ended?(result: OperationResult, index: number, kept: Kept): void | Promise<void>;
};

/** One set of live probes. Forget their readings after each write, keeping once-only work. */
export function formulaPass(ctx: Pick<RunContext, 'executor' | 'backupDir' | 'previous'>) {
  const backup = createBackup(ctx.executor, ctx.backupDir);
  const memos = new Map<string, Promise<unknown>>();
  const done = new Map<string, Promise<unknown>>();
  const formulaCtx: FormulaContext = {
    once: <T>(key: string, work: () => Promise<T>): Promise<T> => {
      if (!done.has(key)) {
        done.set(key, work());
      }
      return done.get(key) as Promise<T>;
    },
    outputs: new Map(),
    executor: ctx.executor,
    ...backup,
    previous: ctx.previous,
    memo: async <T>(key: string, read: () => Promise<T>): Promise<T> => {
      const held = memos.get(key);
      if (held !== undefined) {
        return (await held) as T;
      }
      const reading = read();
      memos.set(key, reading);
      try {
        return await reading;
      } catch (error) {
        // A read that fails is tried again by the next probe that asks.
        if (memos.get(key) === reading) {
          memos.delete(key);
        }
        throw error;
      }
    },
  };
  const forget = () => memos.clear();
  return { formulaCtx, forget };
}

/**
 * Carries out a run's operations through their formulas, and resolves one
 * result for each, in the order the operations were given.
 *
 * - The plan as given: operations that share an id all fail, naming the id. An operation that
 *   requires an id the run does not hold fails, naming it. Operations whose requirements form a
 *   cycle fail, naming the cycle.
 * - Order: an operation starts once every operation it requires has completed. Among the ones
 *   ready to start, the one given first goes first.
 * - Failure: an operation that requires one that failed or was skipped is skipped, and its detail
 *   names that operation. Operations that do not depend on it carry on.
 * - Each operation: an unknown formula, a formula held at another version than the operation
 *   names (the detail names both), inputs its schema rejects, a probe that finds an unknown
 *   shape, an apply that fails, a verify whose check still fails, or a formula that throws, each
 *   fails it, and nothing more of it runs. A check that holds completes it with nothing applied, with the probe's detail or
 *   `already holds`.
 * - Batching: when the operation about to start names a formula with `applyMany`, every other
 *   operation of that formula that is ready at that moment starts with it, ahead of operations of
 *   other formulas given before them. Each is probed and checked; those that need a change are
 *   applied in one `applyMany`. An explicit refusal of a guarded write fails its affected
 *   items. Each other item verifies independently, even on a general failure or throw.
 *   Operations that become ready during the batch wait for the next pick.
 * - Backups: `backup` never overwrites what it saved earlier in the run (see `FormulaContext`).
 * - Memos are forgotten after every apply, whether it succeeded, failed, or threw.
 * - Redaction: the inputs and what the probe found are redacted as
 *   structure, by key name and value shape, before anything is made from them: `describe` gets the
 *   redacted inputs, and findings become text only after. Every value in `secrets`, and every
 *   value structural redaction removed from the inputs, is then removed from each string of the
 *   structure and from every description and detail, which are also redacted as text. A value
 *   shorter than four characters is not removed as text, since it would mangle what surrounds it.
 *   An operation whose id holds a value in `secrets` fails, and its result's id is redacted.
 *
 * - Stopping: when an attended operation or a barrier fails, for any reason, or a program of any
 *   operation may still run (`OutcomeUnknownError`), every operation not yet started is skipped,
 *   naming it. An attended operation or a barrier is never batched with others, so its failure is
 *   its own.
 * - Ending: a `RunEndedError` from `starting` skips that operation and every one not yet started.
 * - Reporting: `starting` is called as an operation starts, and `ended` with its result once it is
 *   decided. An operation that fails or is skipped before it starts gets `ended` only.
 * - Keeping: `ended` is handed what a completed operation keeps, `keep` of its parsed
 *   inputs and what the probe that decided it found: the first probe when its check already held,
 *   and the verify probe after apply, alone or in an `applyMany`. A failed or skipped operation
 *   keeps nothing.
 *
 * Operations held for another executor, and runs queued behind each other, belong to the
 * caller: the Agent's service works one run at a time.
 */
export async function runOperations(
  ctx: RunContext,
  ops: readonly Operation[],
): Promise<OperationResult[]> {
  const results = new Map<number, OperationResult>();
  const { formulaCtx, forget } = formulaPass(ctx);
  const secrets = textual(ctx.secrets);
  // An operation failed or skipped before it starts is still described by its formula.
  const unstarted = (op: Operation): Prepared => prepare(op, ctx.formulas.get(op.formula), secrets);
  // Results decided and not yet handed to `ended`, in the order they were decided. They are handed
  // over outside every `try`, so a throw from `ended` leaves the run rather than failing one
  // operation.
  const decided: { result: OperationResult; index: number; kept: Kept }[] = [];
  const report = async (): Promise<void> => {
    for (let next = decided.shift(); next !== undefined; next = decided.shift()) {
      await ctx.ended?.(next.result, next.index, next.kept);
    }
  };
  // Why a failed operation stopped the run, once one has.
  let stoppedBy: string | undefined;
  // Why the caller ended the run, once it has.
  let endedBy: string | undefined;
  const resolve = (
    index: number,
    prepared: Prepared,
    status: Status,
    detail: string,
    kept: Kept = { kind: 'none' },
    error?: unknown,
  ): void => {
    const outcomeUnknown = error instanceof OutcomeUnknownError;
    const result = {
      ...(outcomeUnknown && { outcomeUnknown }),
      ...(error instanceof NeedsSudoError ? { reason: 'needs-sudo' as const } : {}),
      id: prepared.id,
      operation: prepared.description,
      status,
      detail: prepared.scrub(detail),
    };
    results.set(index, result);
    decided.push({ index, result, kept });
    if (outcomeUnknown) {
      stoppedBy ??= `the run stopped because the outcome of ${prepared.id} is unknown`;
    } else if (status === 'failed' && stops(ops[index]!)) {
      stoppedBy ??= `the run stopped when ${prepared.id} failed`;
    }
  };

  for (const [index, reason] of planFailures(ops)) {
    resolve(index, unstarted(ops[index]!), 'failed', reason);
  }
  await report();
  const indexOf = new Map(ops.map((op, index) => [op.id, index]));
  // For each operation skipped behind a failure, the id of the operation that failed.
  const failedBehind = new Map<number, string>();
  const pending = () => ops.flatMap((op, index) => (results.has(index) ? [] : [{ op, index }]));

  for (let left = pending(); left.length > 0; left = pending()) {
    if (endedBy !== undefined || stoppedBy !== undefined) {
      for (const { op, index } of left) {
        resolve(index, unstarted(op), 'skipped', endedBy ?? stoppedBy!);
      }
      await report();
      break;
    }
    skipDependents(ops, indexOf, results, failedBehind, (index, detail) =>
      resolve(index, unstarted(ops[index]!), 'skipped', detail),
    );
    await report();
    const ready = pending().filter(({ op }) =>
      op.requires.every((id) => results.get(indexOf.get(id)!)?.status === 'completed'),
    );
    const [first] = ready;
    if (first === undefined) {
      // Unreachable once cycles and missing ids have failed; kept so the loop always ends.
      for (const { op, index } of pending()) {
        resolve(index, unstarted(op), 'failed', 'what it requires never completed');
      }
      await report();
      break;
    }
    const formula = ctx.formulas.get(first.op.formula);
    const batch =
      formula?.applyMany === undefined || stops(first.op)
        ? [first]
        : ready.filter(({ op }) => op.formula === first.op.formula && !stops(op));

    const toApply: { index: number; prepared: Prepared; inputs: unknown; found: unknown }[] = [];
    for (const { op, index } of batch) {
      const prepared = prepare(op, formula, secrets);
      try {
        if (prepared.failure !== undefined) {
          resolve(index, prepared, 'failed', prepared.failure);
          continue;
        }
        await ctx.starting(prepared.id, prepared.description, index);
        const { formula: f, inputs } = prepared as Required<Prepared>;
        const probed = await f.probe(formulaCtx, inputs);
        if (!probed.known) {
          resolve(index, prepared, 'failed', unknownShape(prepared, f, probed));
          continue;
        }
        if (f.check(inputs, probed.found, ctx.executor.home)) {
          resolve(
            index,
            prepared,
            'completed',
            probed.detail ?? 'already holds',
            keep(f, inputs, probed.found, ctx.executor.home),
          );
          continue;
        }
        await ctx.beforeChange?.(index);
        if (f.applyMany === undefined) {
          let applied;
          try {
            applied = await f.apply(formulaCtx, inputs, probed.found);
          } finally {
            forget();
          }
          if (!applied.ok) {
            resolve(index, prepared, 'failed', applied.detail);
            continue;
          }
          try {
            const result = await verify(
              { ...formulaCtx, written: applied.written?.get(0) },
              prepared,
              applied.detail,
            );
            if (result[0] === 'completed') {
              await ctx.afterChange?.(index);
            }
            resolve(index, prepared, ...result);
          } catch (error) {
            resolve(
              index,
              prepared,
              'failed',
              `${messageOf(error)}; ${applied.detail}`,
              undefined,
              error,
            );
          }
        } else {
          toApply.push({ index, prepared, inputs, found: probed.found });
        }
      } catch (error) {
        if (error instanceof RunEndedError) {
          endedBy = error.message;
          resolve(index, prepared, 'skipped', error.message);
          break;
        }
        resolve(index, prepared, 'failed', messageOf(error), undefined, error);
      } finally {
        // In `finally`, so an operation decided before a `continue` is handed over too; a throw
        // from `ended` here leaves the run.
        await report();
      }
    }

    if (toApply.length > 0) {
      const f = toApply[0]!.prepared.formula!;
      let applied: Applied;
      try {
        const items = toApply.map(({ inputs, found }) => ({ inputs, found }));
        applied = await f.applyMany!(formulaCtx, items);
      } catch (error) {
        applied = { ok: false, detail: messageOf(error) };
      } finally {
        forget();
      }
      for (const [position, { index, prepared }] of toApply.entries()) {
        const refusal = applied.refused?.get(position);
        if (refusal !== undefined) {
          resolve(index, prepared, 'failed', refusal);
          await report();
          continue;
        }
        const detail = applied.details?.[position] ?? applied.detail;
        try {
          const result = await verify(
            { ...formulaCtx, written: applied.written?.get(position) },
            prepared,
            detail,
          );
          if (result[0] === 'completed') {
            await ctx.afterChange?.(index);
          }
          resolve(index, prepared, ...result);
        } catch (error) {
          resolve(index, prepared, 'failed', `${messageOf(error)}; ${detail}`, undefined, error);
        }
        await report();
      }
    }
  }
  await report();
  return ops.map((_, index) => results.get(index)!);
}

/** Whether an operation's failure stops its run: an attended operation or a barrier. */
function stops(op: Operation): boolean {
  return op.attended === true || op.barrier === true;
}

/**
 * The one-line description `runOperations` reports for an operation, redacted as its result is:
 * what the operator sees in a plan before the run starts. The id when no formula describes it.
 */
export function describeOperation(
  formulas: ReadonlyMap<string, Formula>,
  op: Operation,
  secrets: readonly string[] = [],
): string {
  return prepare(op, formulas.get(op.formula), textual(secrets)).description;
}

type Status = OperationResult['status'];

/** One operation made ready to carry out: its formula, parsed inputs, and how its text is redacted. */
type Prepared = {
  /** The operation's id, with every value in `secrets` removed. */
  id: string;
  /** The formula's description of the redacted inputs, or the id when there is none. Redacted. */
  description: string;
  /** Redacts a description or detail of this operation: removes its values, then redacts as text. */
  scrub(text: string): string;
  /** Redacts what the probe found as structure, then removes this operation's values from it. */
  structure(value: unknown): unknown;
  /** Why the operation fails before it starts, when it does. */
  failure?: string;
  formula?: Formula;
  inputs?: unknown;
};

/**
 * Values to remove as text, in every form a program may print them (`secretForms`): four
 * characters or more, the longest first so none is cut short.
 */
function textual(values: Iterable<string>): string[] {
  return [...new Set([...values].flatMap(secretForms))]
    .filter((v) => v.length >= 4)
    .toSorted((a, b) => b.length - a.length);
}

function removeValues(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) {
    out = out.split(value).join(redacted(value));
  }
  return out;
}

/** Every string in `value`, removing `values` from each. */
function removeFromStrings(value: unknown, values: readonly string[]): unknown {
  if (typeof value === 'string') {
    return removeValues(value, values);
  }
  if (Array.isArray(value)) {
    return value.map((item) => removeFromStrings(item, values));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, removeFromStrings(v, values)]),
    );
  }
  return value;
}

/** The strings of `before` that structural redaction changed in `after`. */
function removedBy(before: unknown, after: unknown, into: string[] = []): string[] {
  if (typeof before === 'string') {
    if (before !== after) {
      into.push(before);
    }
  } else if (Array.isArray(before)) {
    before.forEach((item, i) => removedBy(item, Array.isArray(after) ? after[i] : undefined, into));
  } else if (before !== null && typeof before === 'object') {
    const other = after !== null && typeof after === 'object' ? after : {};
    for (const [k, v] of Object.entries(before)) {
      removedBy(v, (other as Record<string, unknown>)[k], into);
    }
  }
  return into;
}

/** How the text of one operation is redacted, given the values to remove from it. */
function redaction(id: string, values: readonly string[], description = id): Prepared {
  const scrub = (text: string): string => redactText(removeValues(text, values));
  return {
    id,
    description: scrub(description),
    scrub,
    structure: (value) => removeFromStrings(redactValue(value), values),
  };
}

/** Parses the inputs, redacts them, and describes the operation; a failure is recorded, not thrown. */
function prepare(
  op: Operation,
  formula: Formula | undefined,
  secrets: readonly string[],
): Prepared {
  // An id is recorded unredacted, so it is redacted as text too, whatever built it.
  const id = redactString(removeValues(op.id, secrets));
  // Before the inputs parse, what structural redaction removes from them as given is removed.
  const given = redaction(
    id,
    textual([...secrets, ...removedBy(op.inputs, redactValue(op.inputs))]),
  );
  if (formula === undefined) {
    return {
      ...given,
      failure: `no formula named ${op.formula} is held here, and the operation names version ${op.formulaVersion}`,
    };
  }
  if (formula.version !== op.formulaVersion) {
    return {
      ...given,
      failure: `${formula.name} is at version ${formula.version} here, and the operation names version ${op.formulaVersion}`,
    };
  }
  try {
    // Inside the try: a schema's own refinement can throw, which fails only this operation.
    const parsed = formula.inputs.safeParse(op.inputs);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        (i) => `${i.path.join('.') || 'inputs'}: ${i.message}`,
      );
      return { ...given, failure: `its inputs do not fit ${formula.name}: ${issues.join('; ')}` };
    }
    const inputs = parsed.data;
    const shown = formula.redact === undefined ? redactValue(inputs) : formula.redact(inputs);
    const values = textual([...secrets, ...removedBy(inputs, shown)]);
    const prepared = redaction(id, values, formula.describe(removeFromStrings(shown, values)));
    if (id !== op.id) {
      return { ...prepared, failure: 'its id holds a secret value' };
    }
    // Only an id that names this formula and its subject, as operation() builds it, is trusted.
    if (op.id !== `${formula.name}:${formula.subject(inputs)}`) {
      return { ...prepared, failure: `its id is not ${formula.name}:<its subject>` };
    }
    return { ...prepared, formula, inputs };
  } catch (error) {
    return { ...given, failure: messageOf(error) };
  }
}

function unknownShape(
  prepared: Prepared,
  formula: Formula,
  probed: { reason: string; findings: unknown },
): string {
  const findings = JSON.stringify(prepared.structure(probed.findings)) ?? 'nothing';
  const reason =
    formula.name === 'settings.key' ? 'cannot change this setting' : 'does not know this shape';
  return `${formula.name} ${reason}: ${probed.reason}; found ${findings}`;
}

/**
 * Probes and checks again after apply. A verify that completes the operation keeps what its probe
 * found (`keep`).
 */
async function verify(
  ctx: FormulaContext,
  prepared: Prepared,
  applied: string,
): Promise<[Status, string, Kept?]> {
  const { formula: f, inputs } = prepared as Required<Prepared>;
  const probed = await f.probe(ctx, inputs);
  if (!probed.known) {
    return ['failed', `after apply, ${unknownShape(prepared, f, probed)}; ${applied}`];
  }
  return f.check(inputs, probed.found, ctx.executor.home)
    ? ['completed', applied, keep(f, inputs, probed.found, ctx.executor.home)]
    : ['failed', `the check still fails after apply; ${applied}`];
}

/**
 * The operations the plan as given cannot carry out, with why: an id more than one operation
 * holds, a required id the run does not hold, and requirements that form a cycle.
 */
function planFailures(ops: readonly Operation[]): Map<number, string> {
  const failures = new Map<number, string>();
  const byId = new Map<string, number[]>();
  ops.forEach((op, index) => byId.set(op.id, [...(byId.get(op.id) ?? []), index]));
  for (const [id, indexes] of byId) {
    if (indexes.length > 1) {
      for (const index of indexes) {
        failures.set(index, `more than one operation in the run has the id ${id}`);
      }
    }
  }
  ops.forEach((op, index) => {
    const missing = op.requires.filter((id) => !byId.has(id));
    if (missing.length > 0 && !failures.has(index)) {
      failures.set(index, `it requires ${missing.join(', ')}, which is not in the run`);
    }
  });
  // A cycle among operations whose ids are unique: a path from an operation back to itself.
  const requiresOf = (id: string): string[] => {
    const index = byId.get(id);
    return index?.length === 1 ? [...ops[index[0]!]!.requires].filter((r) => byId.has(r)) : [];
  };
  ops.forEach((op, index) => {
    if (failures.has(index) || byId.get(op.id)?.length !== 1) {
      return;
    }
    const cycle = pathBack(op.id, requiresOf);
    if (cycle !== null) {
      failures.set(index, `its requirements form a cycle: ${cycle.join(' → ')}`);
    }
  });
  return failures;
}

/** The shortest path of requirements from `start` back to itself, or null when there is none. */
function pathBack(start: string, requiresOf: (id: string) => string[]): string[] | null {
  const from = new Map<string, string>();
  let frontier = [start];
  while (frontier.length > 0) {
    const after: string[] = [];
    for (const id of frontier) {
      for (const required of requiresOf(id)) {
        if (required === start) {
          const path = [start];
          for (let at = id; at !== start; at = from.get(at) ?? start) {
            path.splice(1, 0, at);
          }
          return [...path, start];
        }
        if (!from.has(required)) {
          from.set(required, id);
          after.push(required);
        }
      }
    }
    frontier = after;
  }
  return null;
}

/**
 * Skips every pending operation that requires one that failed or was skipped, naming it, until no
 * more is skipped. `failedBehind` records, for each skipped operation, the failed operation behind
 * it, so a skip through another names the failure as well.
 */
function skipDependents(
  ops: readonly Operation[],
  indexOf: ReadonlyMap<string, number>,
  results: ReadonlyMap<number, OperationResult>,
  failedBehind: Map<number, string>,
  skip: (index: number, detail: string) => void,
): void {
  for (let changed = true; changed;) {
    changed = false;
    ops.forEach((op, index) => {
      if (results.has(index)) {
        return;
      }
      for (const id of op.requires) {
        const required = indexOf.get(id)!;
        const status = results.get(required)?.status;
        if (status === 'failed') {
          failedBehind.set(index, id);
          skip(index, `requires ${id}, which failed`);
        } else if (status === 'skipped') {
          // Through a skipped operation, the detail names the failure behind it.
          const failed = failedBehind.get(required);
          if (failed !== undefined) {
            failedBehind.set(index, failed);
          }
          skip(
            index,
            `requires ${id}, which was skipped${failed === undefined ? '' : ` because ${failed} failed`}`,
          );
        } else {
          continue;
        }
        changed = true;
        return;
      }
    });
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Combines the operations of every selected planner into one run. Operations with the
 * same id and equal inputs become one, with their
 * `requires` joined; the same id with different inputs is a planning error, thrown. A required id
 * that no planner produced is dropped when a change of the run reported it already true (in
 * `satisfied`) or the planner named for it was not selected (the id is in `unselected`); any
 * other is a planning error, thrown, so a misspelled prerequisite never opens its gate. The order
 * is the order given.
 */
export function combineOperations(
  ops: readonly Operation[],
  satisfied: ReadonlySet<string>,
  unselected: ReadonlySet<string>,
): Operation[] {
  const combined = new Map<string, Operation>();
  for (const op of ops) {
    const prior = combined.get(op.id);
    if (prior === undefined) {
      combined.set(op.id, { ...op, requires: [...new Set(op.requires)] });
    } else if (!isDeepStrictEqual(prior.inputs, op.inputs)) {
      throw new Error(`two planners give ${op.id} different inputs`);
    } else {
      combined.set(op.id, {
        ...prior,
        requires: [...new Set([...prior.requires, ...op.requires])],
      });
    }
  }
  return [...combined.values()].map((op) => ({
    ...op,
    requires: op.requires.filter((id) => {
      if (combined.has(id)) {
        return true;
      }
      if (satisfied.has(id) || unselected.has(id)) {
        return false;
      }
      throw new Error(`${op.id} requires ${id}, which no planner produced`);
    }),
  }));
}
