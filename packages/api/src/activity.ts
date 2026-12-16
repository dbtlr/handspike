import { redactText } from '@handspike/engine/capture/redact.js';
import { packageKey, packageState } from '@handspike/engine/packages/schema.js';
import { z } from 'zod';

// Activity is evidence only. The credential names the Node and the entry kind fixes the
// source. No caller chooses a run, operation status or execution options here.
// Redacting an already redacted shell assignment fingerprints the placeholder again.
const withoutFingerprint = (value: string) =>
  value.replaceAll(/<redacted [a-f0-9]{8}>/gu, '<redacted>');
const text = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((value) => withoutFingerprint(redactText(value)) === withoutFingerprint(value));
export const activityVersions = z.array(text(256)).max(32);

const subject = text(1024);
const reasonLimit = 2048;
const reason = text(reasonLimit);
export const candidateVersion = text(256);
const before = { candidate: candidateVersion.optional(), from: activityVersions.optional() };

export const activityPayloadSchema = z.discriminatedUnion('event', [
  z.strictObject({ event: z.enum(['held', 'hold-changed']), reason, subject, ...before }),
  z.strictObject({ event: z.literal('cleared'), reason, subject }),
  z.strictObject({ event: z.literal('started'), reason, subject, ...before }),
  // An attempt names the sequence of its start in this same log (ADR-0043).
  z.strictObject({
    attempt: z.number().int().positive(),
    event: z.enum(['completed', 'failed', 'interrupted']),
    reason,
    subject,
    to: activityVersions.optional(),
  }),
]);

export type ActivityPayload = z.infer<typeof activityPayloadSchema>;

/** Bound a reason after redacting the whole text, so a cut cannot expose part of a secret. */
export function activityReason(value: string) {
  const safe = redactText(value);
  const limited =
    safe.length <= reasonLimit ? safe : `${safe.slice(0, reasonLimit - 1).toWellFormed()}…`;
  // A cut through a redaction marker can leave an invalid shell assignment.
  return reason.safeParse(limited).data ?? 'No reportable reason.';
}

export function knownCandidate(value: unknown) {
  return typeof value === 'string' ? candidateVersion.safeParse(redactText(value)).data : undefined;
}

/** A package observation may carry many versions or no reliable version. Never invent a subset. */
export function knownVersions(versions: readonly string[] | undefined): string[] | undefined {
  const read = activityVersions.safeParse(versions?.map(redactText));
  return read.success ? read.data : undefined;
}

type PackageVersions = { from?: string[]; candidate?: string };

/** Last observed versions only. Never use an earlier desired state as an installed version. */
export function capturedVersions(payload: unknown): ReadonlyMap<string, PackageVersions> {
  const result = new Map<string, PackageVersions>();
  const captured = z
    .object({ data: packageState, status: z.literal('captured') })
    .safeParse(payload);
  if (!captured.success) {
    return result;
  }
  const { rows, mise, apt } = captured.data.data;
  for (const row of [...rows, ...(mise?.rows ?? []), ...(apt?.rows ?? [])]) {
    const from = knownVersions(row.versions);
    const candidate = 'candidate' in row ? knownCandidate(row.candidate) : undefined;
    const known = { ...(from && { from }), ...(candidate && { candidate }) };
    const key = `packages.item:${packageKey(row)}`;
    result.set(key, known);
    if (row.manager === 'apt' && !row.name.includes(':')) {
      result.set(`${key}:${row.architecture}`, known);
    }
  }
  return result;
}
