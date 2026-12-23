import { planDigestSchema } from '@handspike/api/requests.js';
import { failureChoiceSchema } from '@handspike/engine/fleet/procedures.js';
import { z } from 'zod';

import { procedureRunIdentitySchema } from '../database/procedures.js';
import type { ProcedureRequest } from './plan.js';

// Starting a run or a rollback: what `procedure run` and `procedure rollback` hand the serving Hub, and
// how the Hub answers them.

/** A run under the approval `digest`. */
export type StartRequest = ProcedureRequest & { readonly digest: string };

/** The body of a start: the procedure's name is in its path. */
export const startRequestSchema = z.strictObject({
  digest: planDigestSchema,
  from: z.string().optional(),
  inputs: z.record(z.string(), z.string()),
  onFailure: failureChoiceSchema.optional(),
});

/** The rollback of the latest attempt of `procedure` under the approval `digest`. */
export type RollbackRequest = { readonly digest: string; readonly procedure: string };

/** The body of a rollback's start. The Hub has the input values, so it takes none. */
export const rollbackRequestSchema = z.strictObject({ digest: planDigestSchema });

const problems = z.array(z.string());

/** The answers a command reads. */
export const startAnswerSchema = z.discriminatedUnion('outcome', [
  z.object({ outcome: z.literal('started'), run: procedureRunIdentitySchema }),
  /** The folder or the request no longer makes the plan the digest names. */
  z.object({ outcome: z.literal('plan-changed') }),
  /** A Node failed a check, so nothing started. */
  z.object({ outcome: z.literal('refused'), problems }),
  /** The procedure cannot run as written or as asked for. */
  z.object({ detail: z.string(), outcome: z.literal('invalid') }),
]);

/** What a start came to. The last two are the serving Hub's own state, not the procedure's. */
export type StartAnswer =
  | z.infer<typeof startAnswerSchema>
  | { readonly outcome: 'no-fleet' }
  | { readonly outcome: 'stopping' };
