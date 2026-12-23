import { z } from 'zod';

import { activityVersions, candidateVersion } from './activity.js';
import { runIdentitySchema } from './identity.js';
import { canonicalJson } from './json.js';

// The payloads of the `run` and `operation` entries of the Agent's state-shift log, which
// carry a run's acceptance, its withdrawal, its end, and every change of its operations' statuses.
// They travel in reports like every entry. A payload refuses a field it does not know,
// as the report that carries it does; payloads grow only by adding fields.

/**
 * The most bytes of an operation's identity, written as a JSON string with its quotes, so a run's
 * acceptance entry stays well under the bound on one entry.
 */
export const maxOperationIdentityBytes = 1024;

/** The identity of an operation within its run: `<formula>:<subject>`. */
export const operationIdentitySchema = z
  .string()
  .min(1)
  .refine(
    (id) => Buffer.byteLength(JSON.stringify(id)) <= maxOperationIdentityBytes,
    `An operation's identity is at most ${maxOperationIdentityBytes} bytes as a JSON string.`,
  );

/** A `run` entry: the run was accepted with these operations, withdrawn, or ended. */
export const runPayloadSchema = z.discriminatedUnion('event', [
  z.strictObject({
    event: z.literal('accepted'),
    /** The identities of the run's operations, in the order the push gave them. */
    operations: z.array(operationIdentitySchema).min(1),
    run: runIdentitySchema,
  }),
  z.strictObject({
    event: z.literal('network'),
    operation: operationIdentitySchema,
    phase: z.enum(['changing', 'checking']),
    run: runIdentitySchema,
  }),
  z.strictObject({ event: z.literal('withdrawn'), run: runIdentitySchema }),
  z.strictObject({ event: z.literal('ended'), run: runIdentitySchema }),
]);

export type RunPayload = z.infer<typeof runPayloadSchema>;

/**
 * An `operation` entry: the operation started (`working`, with no detail), or ended with its
 * detail. `interrupted` marks an operation whose outcome is unknown: the Agent failed it at its start
 * because it stopped while the operation was working, or a program of it may still run past its
 * time limit. The Hub cannot assume the change took effect. `applyStarted` marks an
 * ended operation that went on from its check to its apply, so an operation without it changed
 * nothing: its check held, or something failed before the apply. An interrupted one cannot tell.
 */
export const operationPayloadSchema = z.discriminatedUnion('status', [
  z.strictObject({
    candidate: candidateVersion.optional(),
    from: activityVersions.optional(),
    operation: operationIdentitySchema,
    run: runIdentitySchema,
    status: z.literal('working'),
  }),
  z.strictObject({
    applyStarted: z.literal(true).optional(),
    detail: z.string(),
    operation: operationIdentitySchema,
    run: runIdentitySchema,
    status: z.literal('completed'),
    to: activityVersions.optional(),
  }),
  z.strictObject({
    applyStarted: z.literal(true).optional(),
    detail: z.string(),
    interrupted: z.literal(true).optional(),
    operation: operationIdentitySchema,
    reason: z.literal('needs-sudo').optional(),
    run: runIdentitySchema,
    status: z.literal('failed'),
  }),
  z.strictObject({
    detail: z.string(),
    operation: operationIdentitySchema,
    reason: z.enum(['sudo-password-refused', 'sudo-validation-failed']).optional(),
    run: runIdentitySchema,
    status: z.literal('skipped'),
  }),
]);

export type OperationPayload = z.infer<typeof operationPayloadSchema>;

/** The statuses an operation ends in. */
export type EndedStatus = 'completed' | 'failed' | 'skipped';

/**
 * The most bytes of an `operation` entry's payload, as canonical JSON. A detail is cut to fit, so
 * every entry stays well under the bound on one entry.
 */
export const maxOperationPayloadBytes = 256 * 1024;

type EndedFields = {
  readonly operation: string;
  readonly run: string;
  readonly status: EndedStatus;
  readonly reason?: 'needs-sudo' | 'sudo-password-refused' | 'sudo-validation-failed';
  readonly interrupted?: true;
  readonly applyStarted?: true;
  readonly to?: string[];
};

const bytes = (value: unknown): number => Buffer.byteLength(canonicalJson(value));

/**
 * The payload of an `operation` entry that ends an operation, with `detail` whole when the payload
 * fits `maxOperationPayloadBytes` as canonical JSON, and otherwise cut, between characters, to the
 * longest start that fits with a note of how many characters were cut.
 */
export function operationPayload(
  fields: EndedFields,
  detail: string,
): EndedFields & { detail: string } {
  const whole = { ...fields, detail };
  if (bytes(whole) <= maxOperationPayloadBytes) {
    return whole;
  }
  // Cut between graphemes, so no character, or character made of several, is split.
  const characters = Array.from(new Intl.Segmenter().segment(detail), (each) => each.segment);
  const cut = (kept: number) => ({
    ...fields,
    detail: `${characters.slice(0, kept).join('')}… ${characters.length - kept} characters cut`,
  });
  // The longest start that fits: a binary search over how many characters are kept.
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytes(cut(middle)) <= maxOperationPayloadBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return cut(low);
}
