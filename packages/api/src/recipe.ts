import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { publicReason, steps } from './changes.js';
import type { ChangeRequest, ChangeReply, Confirmed, Step, StepResult } from './changes.js';
import { observation } from './inventory.js';
import { checks, itemResult, items } from './tasks.js';
import type { Check, Item, TaskReply, TaskRequest } from './tasks.js';

type Field<R> = keyof R & string;
type Text<R> = { [K in keyof R]-?: R[K] extends string ? K : never }[keyof R] & string;
type View<R> = {
  id: Text<R>;
  title?: Text<R>;
  columns?: Partial<Record<Field<R>, string>>;
  details?: Partial<Record<Field<R>, string>>;
};
type Result<R> = { observedAt: string; rows: R[] } & (
  | { coverage: 'complete'; note?: string }
  | { coverage: 'partial'; note: string }
);

/** Build a Node reader. Parse inputs before calling user code and project each public row through its schema. */
export function defineInventory<I extends z.ZodType, R extends z.ZodType>({
  input,
  row,
  view,
  run,
}: {
  input: I;
  row: R;
  view?: View<z.output<R>>;
  run: (groups: Record<string, z.output<I>>) => Promise<Result<z.input<R>>>;
}) {
  const inputs = z.record(z.string(), input);
  return async (raw: unknown) => {
    const result = await run(inputs.parse(raw));
    // Validate the public JSON representation, where unset optional fields are absent.
    const publicRows = JSON.stringify(result.rows.map((item) => row.parse(item)));
    return observation.parse({
      coverage: result.coverage,
      note: result.note,
      observedAt: result.observedAt,
      rows: JSON.parse(publicRows),
      view,
    });
  };
}

const invalid = {
  kind: 'invalid',
  reason: 'The recipe rejects a group input, its settings or a managed record. Repair it.',
} as const;
function attempt<T>(parse: () => T) {
  try {
    return parse();
  } catch {
    // Validation errors quote private inputs.
    return null;
  }
}

export type ChangeContext<I, S> = {
  groups: Record<string, I>;
  managed: Record<string, S>;
  handBack: boolean;
};
export type ChangeResult<S> =
  | { outcome: 'verified'; after: Step['before']; state: S | null }
  | { outcome: 'failed' | 'uncertain'; reason: string };
/** How long a native change may still wait before it starts, in milliseconds. */
export type ChangeTime = { startWithin: number };
/**
 * What one transaction came to. `stale` and `blocked` promise that it changed no item. The native
 * tool would do something else than the reviewed steps, or something prevents it. The reason of an
 * applied one names what else differs afterwards on the Node.
 */
export type TransactionResult<S> =
  | { kind: 'applied'; reason?: string; results: (ChangeResult<S> & { key: string })[] }
  | { kind: 'stale' | 'blocked'; reason: string };
export type { Step } from './changes.js';

/** Drop unset optional fields, as in the steps that a review sends back. */
function publicSteps(proposed: Step[]) {
  // Validate first: the conversion would turn a value that JSON cannot hold into another one.
  const encoded = JSON.stringify(steps.parse(proposed));
  return steps.parse(JSON.parse(encoded));
}

export type Confirmation<S> = { key: string; after: Step['before']; state: S | null };

/** Convert to the exact JSON input the next planner will parse, and validate that. */
function publicState(raw: unknown, schema: z.ZodType) {
  // A transform may produce a value that is not itself a valid input to the schema.
  const encoded = JSON.stringify(raw);
  const state = z.json().parse(JSON.parse(encoded));
  if (raw !== null) {
    if (state === null) {
      throw new Error('Only an explicit null releases state');
    }
    schema.parse(state);
  }
  return state;
}

function publicConfirmed(raw: Confirmation<unknown>[], lost: Step[], schema: z.ZodType) {
  const open = new Set(lost.map((item) => item.key));
  return raw.map(({ after, key, state }): Confirmed => {
    if (!open.delete(key)) {
      throw new Error('Only a lost step can be confirmed, once');
    }
    return { after: z.json().parse(after), key, state: publicState(state, schema) };
  });
}

function publicResult(raw: ChangeResult<unknown>, key: string, schema: z.ZodType): StepResult {
  return raw.outcome === 'verified'
    ? {
        after: z.json().parse(raw.after),
        key,
        outcome: 'verified',
        state: publicState(raw.state, schema),
      }
    : {
        key,
        outcome: z.enum(['failed', 'uncertain']).parse(raw.outcome),
        reason: publicReason.parse(raw.reason),
      };
}
const noResult = 'The recipe did not return a valid result.';

/** The answer about one transaction. Anything but one valid result per step establishes nothing. */
async function transact(
  due: Step[],
  answer: () => Promise<TransactionResult<unknown>>,
  schema: z.ZodType,
): Promise<ChangeReply> {
  try {
    const raw = await answer();
    if (raw.kind !== 'applied') {
      return {
        kind: z.enum(['stale', 'blocked']).parse(raw.kind),
        reason: publicReason.parse(raw.reason),
      };
    }
    const found = new Map(raw.results.map((result) => [result.key, result]));
    if (raw.results.length !== due.length || !due.every(({ key }) => found.has(key))) {
      throw new Error('A transaction needs one result per step');
    }
    return {
      kind: 'applied',
      ...(raw.reason === undefined ? {} : { reason: publicReason.parse(raw.reason) }),
      results: due.map(({ key }) => publicResult(found.get(key)!, key, schema)),
    };
  } catch {
    return {
      kind: 'applied',
      results: due.map(({ key }) => ({ key, outcome: 'uncertain', reason: noResult })),
    };
  }
}

type Apply<C, S> =
  | { apply: (item: Step, context: C) => Promise<ChangeResult<S>>; applyAll?: never }
  | {
      apply?: never;
      applyAll: (steps: Step[], context: C, time: ChangeTime) => Promise<TransactionResult<S>>;
    };

/**
 * Recompute the reviewed steps in the worker. Only this invocation can apply them. Supply
 * `confirm` to require that a change runs only as it was reviewed, also after an interruption. It
 * reads which of the lost steps have their intended effect, and leaves out every other one. Supply
 * `applyAll` in place of `apply` when the native tool carries out all steps as one transaction.
 */
export function defineChanges<I extends z.ZodType, S extends z.ZodType>(
  recipe: Apply<ChangeContext<z.output<I>, z.output<S>>, z.input<S>> & {
    input: I;
    state: S;
    plan: (
      context: ChangeContext<z.output<I>, z.output<S>>,
    ) => Promise<Step[] | { blocked: string; steps?: Step[] }>;
    confirm?: (
      lost: Step[],
      context: ChangeContext<z.output<I>, z.output<S>>,
    ) => Promise<Confirmation<z.input<S>>[]>;
  },
) {
  const inputs = z.record(z.string(), recipe.input);
  const prior = z.record(z.string(), recipe.state);
  return async (
    raw: unknown,
    request: ChangeRequest,
    { startWithin }: ChangeTime = { startWithin: Infinity },
  ): Promise<ChangeReply> => {
    const startBefore = performance.now() + startWithin;
    const context = attempt(() => {
      // A bad input must block withdrawal even when no group still matches.
      inputs.parse(request.otherGroups ?? {});
      return {
        groups: inputs.parse(raw),
        handBack: request.handBack,
        managed: prior.parse(request.managed),
      };
    });
    if (!context) {
      return invalid;
    }
    const evidence: { confirmed?: Confirmed[]; exact?: true } = recipe.confirm
      ? { exact: true }
      : {};
    if (recipe.confirm && request.lost) {
      const { lost } = request;
      const confirmed = publicConfirmed(await recipe.confirm(lost, context), lost, recipe.state);
      evidence.confirmed = confirmed;
      // The plan must follow from what is confirmed, as it will when the Hub has saved it.
      const settled = new Map(confirmed.map(({ key, state }) => [key, state]));
      // A record keeps its place, as in the Hub, because a planner may follow this order.
      const records = [...new Map([...Object.entries(request.managed), ...settled])];
      const kept = records.filter(([key, state]) => state !== null || !settled.has(key));
      context.managed = prior.parse(Object.fromEntries(kept));
    }
    const proposed = await recipe.plan(context);
    if (!Array.isArray(proposed)) {
      return {
        ...evidence,
        kind: 'blocked',
        reason: publicReason.parse(proposed.blocked),
        ...(proposed.steps ? { steps: publicSteps(proposed.steps) } : {}),
      };
    }
    const current = publicSteps(proposed);
    if (!request.reviewed) {
      return { ...evidence, kind: 'planned', steps: current };
    }
    if (!isDeepStrictEqual(request.reviewed, current)) {
      return { kind: 'stale' };
    }
    const due = current.filter((item) => item.action !== null);
    const { applyAll } = recipe;
    if (applyAll) {
      const left = { startWithin: Math.max(0, startBefore - performance.now()) };
      return due.length
        ? transact(due, async () => applyAll(due, context, left), recipe.state)
        : { kind: 'applied', results: [] };
    }
    const results: StepResult[] = [];
    // Steps are ordered and depend on earlier verification.
    for (const item of due) {
      const { key } = item;
      if (performance.now() >= startBefore) {
        results.push({ key, outcome: 'failed', reason: 'The time to start this step was over.' });
        break;
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = publicResult(await recipe.apply(item, context), key, recipe.state);
        results.push(result);
        if (result.outcome !== 'verified') {
          break;
        }
      } catch {
        results.push({ key, outcome: 'uncertain', reason: noResult });
        break;
      }
    }
    return { kind: 'applied', results };
  };
}

export type TaskContext<G, S, C> = {
  groups: Record<string, G>;
  managed: Record<string, S>;
  otherGroups: string[];
  preview: boolean;
  schedule: string | null;
  /** Whether that schedule has a list of Nodes that names this one. False for a request. */
  scheduleNamesNode: boolean;
  settings: C;
};
type Moved<S> = { key: string; before: Item['before']; after: Item['before']; state?: S };
export type ItemResult<S> =
  | { outcome: 'verified'; after: Item['before']; state?: S; also?: Moved<S>[] }
  | { outcome: 'failed' | 'uncertain'; reason: string; also?: Moved<S>[] };
type Action<I extends z.ZodType, X, S> = {
  input: I;
  plan: (context: X, input: z.output<I>) => Promise<Item[] | { blocked: string }>;
  /**
   * Carry out one planned item. An item that is `privileged` arrives as root, but its planner ran
   * under the recipe account, so check every field of it again.
   */
  apply: (item: Item, context: X, input: z.output<I>, time: ChangeTime) => Promise<ItemResult<S>>;
};
type Inspection<I extends z.ZodType, X> = {
  input: I;
  inspect: (
    context: X & { known: Record<string, string[]> },
    input: z.output<I>,
  ) => Promise<Record<string, Check>>;
};
export type { Check, Finding, Item } from './tasks.js';

function checkState(
  change: { key: string; state?: unknown },
  state: z.ZodType,
  managed: Record<string, unknown>,
) {
  if (change.state === null || !Object.hasOwn(managed, change.key)) {
    throw new Error('A task cannot change which items are managed');
  }
  state.parse(change.state);
}

function publicItemResult(
  raw: unknown,
  state: z.ZodType,
  managed: Record<string, unknown>,
  key: string,
) {
  // Unset optional fields disappear, as they would on the way to the Hub.
  const encoded = JSON.stringify(raw);
  const result = itemResult.parse(JSON.parse(encoded));
  const own = result.outcome === 'verified' ? [{ key, state: result.state }] : [];
  for (const change of [...own, ...(result.also ?? [])]) {
    if (change.state !== undefined) {
      checkState(change, state, managed);
    }
  }
  return result;
}

function publicItems(raw: Item[], state: z.ZodType, managed: Record<string, unknown>) {
  const encoded = JSON.stringify(raw);
  const proposed = items.parse(JSON.parse(encoded));
  for (const item of proposed) {
    if (item.state !== undefined) {
      checkState({ key: item.key, state: item.state }, state, managed);
    }
  }
  return proposed;
}

function blocked(reason: string): TaskReply {
  return { kind: 'blocked', reason };
}

/** Publish named tasks. Each action and inspection receives inputs validated on the Node. */
export function defineTasks<
  G extends z.ZodType,
  S extends z.ZodType,
  C extends z.ZodType,
  T extends Record<string, z.ZodType>,
>(recipe: {
  input: G;
  settings: C;
  state: S;
  tasks: {
    [K in keyof T]:
      | Action<T[K], TaskContext<z.output<G>, z.output<S>, z.output<C>>, z.input<S>>
      | Inspection<T[K], TaskContext<z.output<G>, z.output<S>, z.output<C>>>;
  };
}) {
  const inputs = z.record(z.string(), recipe.input);
  const prior = z.record(z.string(), recipe.state);
  return async (
    raw: unknown,
    request: TaskRequest,
    { startWithin }: ChangeTime = { startWithin: Infinity },
  ): Promise<TaskReply> => {
    const startBefore = performance.now() + startWithin;
    const task = Object.hasOwn(recipe.tasks, request.name) ? recipe.tasks[request.name] : undefined;
    if (!task) {
      return blocked('This recipe has no task with that name.');
    }
    const context = attempt(() => ({
      groups: inputs.parse(raw),
      managed: prior.parse(request.managed),
      otherGroups: Object.keys(inputs.parse(request.otherGroups)),
      preview: request.preview,
      schedule: request.schedule,
      scheduleNamesNode: request.schedule !== null && request.scheduleNamesNode === true,
      settings: recipe.settings.parse(request.settings),
    }));
    if (!context) {
      return invalid;
    }
    const parsed = attempt(() => ({ input: task.input.parse(request.input) }));
    if (!parsed) {
      return blocked('Invalid task input.');
    }
    const { input } = parsed;
    if (request.item && (request.preview || 'inspect' in task)) {
      return blocked('Only an action that is no preview can carry out an item.');
    }
    if ('inspect' in task) {
      if (request.preview) {
        return blocked('An inspection has no preview.');
      }
      const results = checks.parse(await task.inspect({ ...context, known: request.known }, input));
      for (const [name, check] of Object.entries(results)) {
        const subjects =
          check.outcome === 'complete' ? new Set([...check.covered, ...check.uncovered]) : null;
        if (subjects && request.known[name]?.some((subject) => !subjects.has(subject))) {
          throw new Error('A completed check must account for every known subject');
        }
      }
      return { checks: results, kind: 'checks' };
    }
    if (!request.preview && !request.allowApply) {
      return blocked('Start the Agent with --allow-apply to run this task.');
    }
    if (!request.item) {
      const proposed = await task.plan(context, input);
      return Array.isArray(proposed)
        ? { items: publicItems(proposed, recipe.state, context.managed), kind: 'items' }
        : blocked(publicReason.parse(proposed.blocked));
    }
    try {
      const left = { startWithin: Math.max(0, startBefore - performance.now()) };
      const result = await task.apply(request.item, context, input, left);
      return {
        kind: 'acted',
        result: publicItemResult(result, recipe.state, context.managed, request.item.key),
      };
    } catch {
      return {
        kind: 'acted',
        result: { outcome: 'uncertain', reason: 'The recipe did not return a valid result.' },
      };
    }
  };
}
