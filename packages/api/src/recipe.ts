import { isDeepStrictEqual } from 'node:util';

import { z } from 'zod';

import { publicReason, steps } from './changes.js';
import type { ChangeRequest, ChangeReply, Step, StepResult } from './changes.js';
import { observation } from './inventory.js';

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

export type ChangeContext<I, S> = {
  groups: Record<string, I>;
  managed: Record<string, S>;
  handBack: boolean;
};
export type ChangeResult<S> =
  | { outcome: 'verified'; after: Step['before']; state: S | null }
  | { outcome: 'failed' | 'uncertain'; reason: string };
export type { Step } from './changes.js';

/** Recompute the reviewed steps in the worker. Only this invocation can apply them. */
export function defineChanges<I extends z.ZodType, S extends z.ZodType>(recipe: {
  input: I;
  state: S;
  plan: (context: ChangeContext<z.output<I>, z.output<S>>) => Promise<Step[] | { blocked: string }>;
  apply: (
    item: Step,
    context: ChangeContext<z.output<I>, z.output<S>>,
  ) => Promise<ChangeResult<z.input<S>>>;
}) {
  const inputs = z.record(z.string(), recipe.input);
  const prior = z.record(z.string(), recipe.state);
  return async (raw: unknown, request: ChangeRequest): Promise<ChangeReply> => {
    // A bad input must block withdrawal even when no group still matches.
    inputs.parse(request.otherGroups ?? {});
    const context = {
      groups: inputs.parse(raw),
      handBack: request.handBack,
      managed: prior.parse(request.managed),
    };
    const proposed = await recipe.plan(context);
    if (!Array.isArray(proposed)) {
      return { kind: 'blocked', reason: publicReason.parse(proposed.blocked) };
    }
    const current = steps.parse(proposed);
    if (!request.reviewed) {
      return { kind: 'planned', steps: current };
    }
    if (!isDeepStrictEqual(request.reviewed, current)) {
      return { kind: 'stale' };
    }
    const results: StepResult[] = [];
    // Steps are ordered and depend on earlier verification.
    for (const item of current) {
      if (item.action === null) {
        continue;
      }
      const { key } = item;
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await recipe.apply(item, context);
        if (result.outcome === 'verified') {
          // Validate the exact JSON input the next planner will parse. A transform
          // may produce a value that is not itself a valid input to the schema.
          const encoded = JSON.stringify(result.state);
          const state = z.json().parse(JSON.parse(encoded));
          if (result.state !== null) {
            if (state === null) {
              throw new Error('Only an explicit null releases state');
            }
            recipe.state.parse(state);
          }
          results.push({
            after: z.json().parse(result.after),
            key,
            outcome: 'verified',
            state,
          });
        } else {
          results.push({
            key,
            outcome: z.enum(['failed', 'uncertain']).parse(result.outcome),
            reason: publicReason.parse(result.reason),
          });
          break;
        }
      } catch {
        results.push({
          key,
          outcome: 'uncertain',
          reason: 'The recipe did not return a valid result.',
        });
        break;
      }
    }
    return { kind: 'applied', results };
  };
}
