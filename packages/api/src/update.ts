import { z } from 'zod';

import { attemptIdentitySchema, instanceIdentitySchema } from './identity.js';
import { isSemanticVersion } from './version.js';

// The Agent's update call (ADR-0040, ADR-0041), served at `updatePath`. A Hub at any version calls
// an Agent at any version through it, so the request and the answer never change in shape: no
// field is ever added to the request, removed, or retyped, and a new need is met by a new path
// beside this one. The caller's credential travels in a header, outside this shape, so the
// authentication record can change its form without touching the call.
//
// The request is `POST` with a `multipart/form-data` body:
//
// 1. A part named `manifest`, first: a text part with no filename, holding the manifest as JSON in
//    UTF-8. A receiver also accepts the manifest as a file part; a sender always sends text.
// 2. One part per binary the manifest lists, named for the program (`agent` or `cli`), each with a
//    filename, holding the binary's bytes.
//
// A part with any other name, a missing or repeated part, or a binary part the manifest does not
// list is `malformed`.

/** The binaries the update call carries, each named for its program. */
export const binaryNames = ['agent', 'cli'] as const;

export type BinaryName = (typeof binaryNames)[number];

/** The HTTP method of the update call. */
export const updateMethod = 'POST';

/** The names of the body's parts: the manifest, then one file part per binary it lists. */
export const updateParts = {
  agent: 'agent',
  cli: 'cli',
  manifest: 'manifest',
} as const satisfies Record<BinaryName | 'manifest', string>;

/**
 * The build targets handspike builds the Agent and the CLI for, named as Loom's compile targets are
 * without their `bun-` prefix: the `<platform>` part of a release asset `<name>-<platform>`, such as
 * `handspike-agent-linux-x64-musl`. The manifest's `target` is any string, so a target added later
 * reads as `wrong_platform` on an Agent that does not know it, not as `malformed`.
 */
export const buildTargets = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-arm64-musl',
  'linux-x64',
  'linux-x64-baseline',
  'linux-x64-musl',
] as const;

/** A binary the call carries: its SHA-256 and its size, which the Agent checks before staging it. */
export const updateBinarySchema = z.strictObject({
  /** The SHA-256 of the binary's bytes, 64 hexadecimal digits in lower case. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  /** The binary's size in bytes. */
  size: z.int().positive(),
});

export type UpdateBinary = z.infer<typeof updateBinarySchema>;

const semanticVersionSchema = z
  .string()
  .refine(isSemanticVersion, 'Not a semantic version without build metadata.');

/**
 * The manifest part of the update call. The Agent rejects a key it does not know, as every receiver
 * of a request does (ADR-0040); since the shape never changes, no Hub ever sends one.
 *
 * A binary the manifest omits is one the Hub holds to be at `version` already. The Agent checks that
 * its installed copy is, and refuses with `not_at_version` when it is not. Whether a binary differs
 * is decided by version, never by its bytes: a listed binary whose program is already at `version`
 * is checked and not staged.
 */
export const updateManifestSchema = z.strictObject({
  /** The attempt this call belongs to. A retry of the call within one attempt repeats it. */
  attempt: attemptIdentitySchema,
  binaries: z.strictObject({
    agent: updateBinarySchema.optional(),
    cli: updateBinarySchema.optional(),
  }),
  /** The build target the binaries were built for, one of `buildTargets` from a Hub at this version. */
  target: z.string().min(1),
  /**
   * The handspike version to bring the Agent and the CLI to: the Hub's own version, which must equal
   * the version the request's `Handspike-Version` header names, or the call is `version_mismatch`.
   */
  version: semanticVersionSchema,
});

export type UpdateManifest = z.infer<typeof updateManifestSchema>;

/**
 * Why an Agent refused the update call. A reader takes any string as the reason, so these are the
 * reasons an Agent at this version gives, not a closed list.
 *
 * - `malformed`: the body is not the manifest and the binary parts it lists, or the manifest does
 *   not parse.
 * - `version_mismatch`: the manifest's `version` is not the version the `Handspike-Version` header
 *   names.
 * - `wrong_platform`: the manifest's `target` is not the Agent's own build target, or the Agent was
 *   not built for a release target.
 * - `hash_mismatch`: a binary's bytes do not match its size or SHA-256.
 * - `not_at_version`: the manifest omits a binary whose installed copy is not at `version`. The Hub
 *   makes one more call within the same step, carrying every binary.
 * - `staging_failed`: the Agent could not write a binary where it stages it, such as on a full disk.
 * - `update_under_way`: the Agent is putting a staged set in place or restarting. The Hub calls again
 *   within the step's bound; the refusal does not fail the step.
 */
export const updateRefusalReasons = [
  'malformed',
  'version_mismatch',
  'wrong_platform',
  'hash_mismatch',
  'not_at_version',
  'staging_failed',
  'update_under_way',
] as const;

export type UpdateRefusalReason = (typeof updateRefusalReasons)[number];

/**
 * The call is accepted, answered with HTTP 202. The Agent discarded any set an earlier call staged,
 * checked every binary, staged the ones whose program is not at `version`, and will put them in
 * place once the operation it is working on finishes. It restarts exactly when `staged` holds
 * `agent`. `attempt` and `version` equal the request's; the Hub reads any other as no answer.
 */
export const updateAcceptedSchema = z.object({
  attempt: attemptIdentitySchema,
  /** The instance that took the call, for diagnostics. */
  instance: instanceIdentitySchema,
  outcome: z.literal('accepted'),
  /** The binaries the Agent staged: at least one, each once. */
  staged: z
    .array(z.enum(binaryNames))
    .min(1)
    .refine((names) => new Set(names).size === names.length, 'A binary is listed twice.'),
  version: semanticVersionSchema,
});

/**
 * Nothing differs, answered with HTTP 200: the running Agent, the installed Agent binary, and the
 * installed CLI are all at `version`, and no other set is staged. The Agent recorded the attempt as
 * completed, so its next report names it, and the step succeeds on that report (ADR-0041).
 * `attempt` and `version` equal the request's; the Hub reads any other as no answer.
 */
export const updateCurrentSchema = z.object({
  attempt: attemptIdentitySchema,
  /** The instance that answered, for diagnostics. */
  instance: instanceIdentitySchema,
  outcome: z.literal('current'),
  version: semanticVersionSchema,
});

/** The call is refused and changed nothing, answered with HTTP 422. */
export const updateRefusedSchema = z.object({
  /** One sentence on what was wrong, naming the binary or field. */
  detail: z.string(),
  /** The instance that answered, for diagnostics. */
  instance: instanceIdentitySchema,
  outcome: z.literal('refused'),
  /** One of `updateRefusalReasons` from an Agent at this version; any string from another. */
  reason: z.string(),
});

/**
 * The answer to the update call. The Hub decides by `outcome`, never by the HTTP status. A reader
 * ignores a field it does not know, so these schemas strip unknown keys. Anything that does not
 * parse as this shape, such as a lost connection, a timeout, a 5xx, or the 404 of an Agent built
 * before the call existed, is no answer: the Hub may call again within the step's bound with the
 * same attempt (ADR-0041). A refusal of the `Handspike-Version` header is the 426 answer of
 * ADR-0040, and a refusal of the credential is the authentication answer, neither of them this shape.
 */
export const updateAnswerSchema = z.discriminatedUnion('outcome', [
  updateAcceptedSchema,
  updateCurrentSchema,
  updateRefusedSchema,
]);

export type UpdateAnswer = z.infer<typeof updateAnswerSchema>;
