import { z } from 'zod';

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
