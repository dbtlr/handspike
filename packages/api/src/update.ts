import { z } from 'zod';

import { attemptIdentitySchema, instanceIdentitySchema } from './identity.js';
import { semanticVersionSchema } from './version.js';

// The Agent's update call (ADR-0040, ADR-0041), served at `updatePath`. A Hub at any version calls
// an Agent at any version through it, so the request and the answer never change in shape: no
// field is ever added to the request, removed, or retyped, and a new need is met by a new path
// beside this one. The caller's credential travels in a header, outside this shape, so
// ADR-0053 can add a form of credential without touching the call.
//
// The request is `POST` with a `multipart/form-data` body:
//
// 1. A part named `manifest`, first: a text part with no filename, holding the manifest as JSON in
//    UTF-8. A receiver also accepts the manifest as a file part, and ignores its `Content-Type` and
//    any charset that names; a sender always sends text.
// 2. One part per binary the manifest lists, named for the program (`agent` or `cli`), each with a
//    filename, holding the binary's bytes. A receiver ignores a binary part's `Content-Type`.
//
// The receiver refuses as `malformed` a body whose first part is not `manifest`, a part with any
// other name, a missing or repeated part, a binary part without a filename, and a binary part the
// manifest does not list.
//
// The receiver reads the body as it arrives and never holds it whole: Bun's `Request.formData()`
// buffers the whole body, so the Agent parses the multipart stream itself and writes each binary
// to disk as its bytes come. The body is bounded by the manifest: at most `manifestPartLimit` for
// the manifest, each binary's declared `size` for its part, and `framingAllowance` for the
// boundaries and part headers together. A binary part longer than its `size` is `hash_mismatch` on
// a call that is not `current` and `malformed` under `current`; a manifest or framing past its limit
// is `malformed`. A `size` is at most `binarySizeLimit`, so the body is at most 8 GiB and 128 KiB,
// inside the transport's cap: the Agent's `Bun.serve` sets
// `maxRequestBodySize` to `Number.MAX_SAFE_INTEGER` bytes, above Bun's default of 128 MiB, and
// every path that reads a body enforces its own bound. A binary within the limit is staged while
// the disk has room, and `staging_failed` answers when it has none.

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
 * The largest manifest part, in bytes, that every receiver reads. A manifest is a few hundred
 * bytes; a sender never sends one near this.
 */
export const manifestPartLimit = 64 * 1024;

/**
 * The most bytes of multipart framing, the boundaries and every part's headers together, that every
 * receiver reads beside the manifest and the binaries.
 */
export const framingAllowance = 64 * 1024;

/**
 * The largest `size` a manifest may declare for one binary, 4 GiB: many times any build of the Agent
 * or the CLI, and small enough that the declared sizes and the limits above stay far inside the
 * transport's cap. A manifest declaring more does not parse, so the call is `malformed`.
 */
export const binarySizeLimit = 4 * 1024 ** 3;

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
  /**
   * The binary's size in bytes, at most `binarySizeLimit`, which also bounds how much of its part the
   * Agent reads.
   */
  size: z.int().positive().max(binarySizeLimit),
});

export type UpdateBinary = z.infer<typeof updateBinarySchema>;

/**
 * The manifest part of the update call. The Agent rejects a key it does not know, as every receiver
 * of a request does (ADR-0040); since the shape never changes, no Hub ever sends one.
 *
 * Whether a program is at `version` is decided by version, never by bytes. The Agent is at it only
 * when both the running Agent and its installed binary are; the CLI is at it when the installed CLI
 * is. When both are, the call is `current` whatever its `target` and binaries: the Agent reads and
 * discards the binary parts, up to the manifest's bound, without checking their hash or writing them
 * (a part longer than its declared size is still `malformed`, since the body cannot be read past
 * it). Otherwise
 * a listed binary whose program is at `version` is checked and not staged, and one whose program is
 * not is staged. A binary the manifest omits is one the Hub holds to be at `version` already; the
 * Agent refuses with `not_at_version` when its program is not.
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
 * Why an Agent refused the update call, in the order the Agent checks (ADR-0041). The
 * `Handspike-Version` header and the credential are checked before all of these, and answered
 * outside this shape. The `current` answer is decided after `update_under_way`, so a Node already at
 * the version is never refused for its target or its binaries. A reader takes any string as the
 * reason, so these are the reasons an Agent at this version gives, not a closed list.
 *
 * - `malformed`: the body's first part is not a manifest that parses within `manifestPartLimit`.
 *   Also, found while the body is read: another part name, a missing or repeated part, a binary
 *   part without a filename or that the manifest does not list, or framing past `framingAllowance`.
 * - `version_mismatch`: the manifest's `version` is not the version the `Handspike-Version` header
 *   names.
 * - `update_under_way`: the Agent is putting a staged set in place or restarting. The Hub calls again
 *   within the step's bound; the refusal does not fail the step.
 * - `wrong_platform`: the manifest's `target` is not the Agent's own build target, or the Agent was
 *   not built for a release target.
 * - `hash_mismatch`: on a call that is not `current`, a listed binary does not match its size or
 *   SHA-256, whether or not it would be staged.
 * - `not_at_version`: the manifest omits a binary whose program is not at `version`. The Hub makes
 *   one more call within the same step, carrying every binary.
 * - `staging_failed`: the Agent could not write a binary where it stages it, such as on a full disk.
 * - `download_failed`: on the update call of the Agent connection (ADR-0054), the download of a
 *   binary the Agent would stage failed, answered anything but 200, ended short, or brought no
 *   bytes for 60 seconds. The Hub calls again within the step's bound; the refusal does not fail
 *   the step.
 */
export const updateRefusalReasons = [
  'malformed',
  'version_mismatch',
  'update_under_way',
  'wrong_platform',
  'hash_mismatch',
  'not_at_version',
  'staging_failed',
  'download_failed',
] as const;

export type UpdateRefusalReason = (typeof updateRefusalReasons)[number];

/**
 * The call is accepted, answered with HTTP 202. The Agent checked every binary, staged the ones
 * whose program is not at `version`, superseding any set staged earlier and its attempt, and will
 * put them in place once the operation it is working on finishes. It restarts exactly when
 * `staged` holds `agent`. `attempt` and `version` equal the request's; the Hub reads any other as
 * no answer.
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
 * Nothing differs, answered with HTTP 200: the Agent and the CLI are both at `version`, whatever the
 * call's `target` and binaries. The Agent discarded any set staged earlier, recorded the attempt as
 * completed, and reports promptly. The step succeeds on that report once the Hub has confirmed the
 * Agent accepts its credential, and fails at its bound otherwise (ADR-0041). `attempt` and `version`
 * equal the request's; the Hub reads any other as no answer.
 */
export const updateCurrentSchema = z.object({
  attempt: attemptIdentitySchema,
  /** The instance that answered, for diagnostics. */
  instance: instanceIdentitySchema,
  outcome: z.literal('current'),
  version: semanticVersionSchema,
});

/**
 * The call is refused and staged nothing, answered with HTTP 422. A set an earlier call staged for
 * the same version, and its attempt, stay as they were (ADR-0041).
 */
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
 * The HTTP statuses that carry an answer. The Hub reads `outcome` only from a body with one of
 * these, and decides by `outcome`, not by which of them came. Any other status, a 5xx included, is
 * no answer, whatever its body holds, except the two refusals `updateAnswerSchema` names, which fail
 * the step.
 */
export const updateAnswerStatuses = [200, 202, 422] as const;

/**
 * The answer to the update call, read only from a response whose status is in
 * `updateAnswerStatuses`. A reader ignores a field it does not know, so these schemas strip unknown
 * keys. Two refusals come outside this shape and fail step 1 at once, as ADR-0040 says: the 426
 * answer of ADR-0040 to the `Handspike-Version` header, and the 401 answer of ADR-0053 to the
 * credential. Anything else, such as a lost connection, a timeout, a 5xx, the 404 of an Agent built
 * before the call existed, or a body that does not parse as this shape, is no answer: the Hub may
 * call again within the step's bound with the same attempt (ADR-0041).
 */
export const updateAnswerSchema = z.discriminatedUnion('outcome', [
  updateAcceptedSchema,
  updateCurrentSchema,
  updateRefusedSchema,
]);

export type UpdateAnswer = z.infer<typeof updateAnswerSchema>;
