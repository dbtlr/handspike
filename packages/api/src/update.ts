import { z } from 'zod';

import { attemptIdentitySchema, instanceIdentitySchema } from './identity.js';
import { semanticVersionSchema } from './version.js';

// The update call (ADR-0040, ADR-0041, ADR-0054): a call named `update` on the Agent connection,
// whose body is the manifest below and nothing else. A Hub at any version calls an Agent at any
// version through it, so the manifest and the answer never change in shape: no field is ever added
// to the manifest, removed, or retyped, and a new need is met by a new call beside this one. The
// Hub's version and credential are checked at the connection's `hello`, outside this shape, so
// ADR-0053 can add a form of credential without touching the call.
//
// The Agent downloads each binary it would stage from the Hub's build download,
// `buildPath(target, program)` of `./paths.ts`, writing it to disk as its bytes come and reading at
// most the size the manifest declares, then checks its size and SHA-256. A listed binary it would
// not stage is neither downloaded nor checked. A `size` is at most `binarySizeLimit`.

/** The binaries the update call names, each by its program. */
export const binaryNames = ['agent', 'cli'] as const;

export type BinaryName = (typeof binaryNames)[number];

/**
 * The largest `size` a manifest may declare for one binary, 4 GiB: many times any build of the Agent
 * or the CLI. A manifest declaring more does not parse, so the call is `malformed`.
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

/** A binary the call names: its SHA-256 and its size, which the Agent checks before staging it. */
export const updateBinarySchema = z.strictObject({
  /** The SHA-256 of the binary's bytes, 64 hexadecimal digits in lower case. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  /**
   * The binary's size in bytes, at most `binarySizeLimit`, which also bounds how much of its
   * download the Agent reads.
   */
  size: z.int().positive().max(binarySizeLimit),
});

export type UpdateBinary = z.infer<typeof updateBinarySchema>;

/**
 * The update call's body. The Agent rejects a key it does not know, as every receiver of a request
 * does (ADR-0040); since the shape never changes, no Hub ever sends one.
 *
 * Whether a program is at `version` is decided by version, never by bytes. The Agent is at it only
 * when both the running Agent and its installed binary are; the CLI is at it when the installed CLI
 * is. When both are, the call is `current` whatever its `target` and binaries, and the Agent
 * downloads nothing. Otherwise a listed binary whose program is not at `version` is downloaded,
 * checked and staged, and one whose program is at it is neither downloaded nor checked. A binary
 * the manifest omits is one the Hub holds to be at `version` already; the Agent refuses with
 * `not_at_version` when its program is not.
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
   * the version the Hub's `hello` named on the connection, or the call is `version_mismatch`.
   */
  version: semanticVersionSchema,
});

export type UpdateManifest = z.infer<typeof updateManifestSchema>;

/**
 * Why an Agent refused the update call, in the order the Agent checks (ADR-0041). The Hub's version
 * and credential are checked at the connection's `hello`, before all of these. The `current` answer
 * is decided after `update_under_way`, so a Node already at the version is never refused for its
 * target or its binaries. A reader takes any string as the reason, so these are the reasons an
 * Agent at this version gives, not a closed list.
 *
 * - `malformed`: the body is not a manifest that parses.
 * - `version_mismatch`: the manifest's `version` is not the version the Hub's `hello` named.
 * - `update_under_way`: the Agent is putting a staged set in place or restarting. The Hub calls again
 *   within the step's bound; the refusal does not fail the step.
 * - `wrong_platform`: the manifest's `target` is not the Agent's own build target, or the Agent was
 *   not built for a release target.
 * - `hash_mismatch`: a binary the Agent downloaded to stage does not match its size or SHA-256. A
 *   listed binary it would not stage is neither downloaded nor checked (ADR-0054).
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
 * The call is accepted, answered with status 202. The Agent checked every binary it stages, staged the ones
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
 * Nothing differs, answered with status 200: the Agent and the CLI are both at `version`, whatever the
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
 * The call is refused and staged nothing, answered with status 422. A set an earlier call staged for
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
 * The statuses that carry an answer. The Hub reads `outcome` only from a body with one of these,
 * and decides by `outcome`, not by which of them came. Any other status, a 5xx included, is no
 * answer, whatever its body holds, except the refusal `updateAnswerSchema` names, which fails the
 * step.
 */
export const updateAnswerStatuses = [200, 202, 422] as const;

/**
 * The answer to the update call, read only from an answer whose status is in
 * `updateAnswerStatuses`. A reader ignores a field it does not know, so these schemas strip unknown
 * keys. Two refusals come outside this shape and fail step 1 at once, as ADR-0040 says: the 426
 * answer of ADR-0040 to the Hub's version, and the Agent closing its connection at the `hello`,
 * which refuses the Hub's credential (ADR-0054). Anything else, such as a closed connection, no
 * answer in time, a 5xx, or a body that does not parse as this shape, is no answer: the Hub may
 * call again within the step's bound with the same attempt (ADR-0041).
 */
export const updateAnswerSchema = z.discriminatedUnion('outcome', [
  updateAcceptedSchema,
  updateCurrentSchema,
  updateRefusedSchema,
]);

export type UpdateAnswer = z.infer<typeof updateAnswerSchema>;
