import { z } from 'zod';

import { declaredPath } from '../executor/path.js';
import { InvalidFleetFileError } from '../fleet/repo.js';

/** The shape of each composed layer document. Validated after merging, so a fault names the document. */

/**
 * A path the Fleet configuration declares, absolute or home-relative, as `declaredPath` gives it
 * (ADR-0034): a relative path, or one with a `..` part, fails when the configuration is read.
 */
const declaredPathSchema = z.string().transform((path, ctx) => {
  try {
    return declaredPath(path);
  } catch (error) {
    ctx.addIssue({
      code: 'custom',
      message: error instanceof Error ? error.message : String(error),
    });
    return z.NEVER;
  }
});

/**
 * The workspace root the capture scope carries, though no provider reads it now: the one key left
 * of the workspaces declaration until capture is reshaped around the core (HSPK-93).
 */
export const workspacesSchema = z.strictObject({
  root: declaredPathSchema.default('~/workspaces'),
});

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
