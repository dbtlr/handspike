import { z } from 'zod';

import { InvalidFleetFileError } from '../fleet/repo.js';

/** The shape of each composed layer document. Validated after merging, so a fault names the document. */

export const looseRecord = z.record(z.string(), z.unknown());

/** Validates one composed document, defaulting an absent one to the schema's empty value. */
export function document<Schema extends z.ZodType>(
  data: Record<string, unknown>,
  key: string,
  schema: Schema,
): z.output<Schema> {
  const parsed = schema.safeParse(data[key] ?? {});
  if (!parsed.success) {
    throw new InvalidFleetFileError(
      `layers/*/${key}.yaml`,
      parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return parsed.data;
}
