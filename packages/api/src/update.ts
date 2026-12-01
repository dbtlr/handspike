import { z } from 'zod';

import { instanceIdentitySchema } from './identity.js';
import { isSemanticVersion } from './version.js';

// The Agent's update call (ADR-0040, ADR-0041), served at `updatePath`. A Hub at any version calls
// an Agent at any version through it, so the request and the answer never change in shape: no
// field is ever added, removed, or retyped, and a new need is met by a new path beside this one.
// The caller's credential travels in a header, outside this shape, so the authentication record
// can change its form without touching the call.
//
// OPEN FORK: the body is `multipart/form-data`, a JSON manifest part and one file part per binary,
// so the binaries travel as bytes, not as base64 inside JSON, and the Agent can check the manifest
// before it reads a binary. The other options are a JSON body with base64 binaries, which grows
// each binary by a third, and a manifest that names URLs the Agent fetches from the Hub, which
// makes the Agent call the Hub inside the call and needs a second path that never changes.

/** The binaries the update call carries, each named for its program. */
export const binaryNames = ['agent', 'cli'] as const;

export type BinaryName = (typeof binaryNames)[number];

/** The names of the body's parts: the manifest, then one file part per binary it lists. */
export const updateParts = {
  agent: 'agent',
  cli: 'cli',
  manifest: 'manifest',
} as const satisfies Record<BinaryName | 'manifest', string>;

/** The operating systems handspike builds the Agent and the CLI for, as the platform names them. */
export const operatingSystems = ['darwin', 'linux'] as const;

/** The architectures handspike builds the Agent and the CLI for, as the platform names them. */
export const architectures = ['arm64', 'x64'] as const;

/** A binary the call carries: its SHA-256 and its size, which the Agent checks before staging it. */
export const updateBinarySchema = z.strictObject({
  /** The SHA-256 of the binary's bytes, 64 hexadecimal digits in lower case. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  /** The binary's size in bytes. */
  size: z.int().positive(),
});

export type UpdateBinary = z.infer<typeof updateBinarySchema>;

/**
 * The manifest part of the update call. The Agent rejects a key it does not know, as every receiver
 * of a request does (ADR-0040); since the shape never changes, no Hub ever sends one.
 *
 * A binary the manifest omits is one the Hub holds to be at `version` already. The Agent then checks
 * that its installed copy is at that version, and refuses the call with `not_at_version` when it is
 * not. A binary the manifest lists has a file part of the same name, and a file part has a manifest
 * entry; the Agent refuses any other body as `malformed`.
 */
export const updateManifestSchema = z.strictObject({
  /** The operating system and architecture the binaries were built for. */
  arch: z.enum(architectures),
  binaries: z.strictObject({
    agent: updateBinarySchema.optional(),
    cli: updateBinarySchema.optional(),
  }),
  os: z.enum(operatingSystems),
  /** The handspike version to bring the Agent and the CLI to: the Hub's own version. */
  version: z.string().refine(isSemanticVersion, 'Not a semantic version without build metadata.'),
});

export type UpdateManifest = z.infer<typeof updateManifestSchema>;

/**
 * Why an Agent refused the update call. A reader takes any string as the reason, so these are the
 * reasons an Agent at this version gives, not a closed list.
 *
 * - `malformed`: the body is not one manifest part and the file parts it lists.
 * - `wrong_platform`: the manifest's operating system or architecture is not the Node's.
 * - `hash_mismatch`: a binary's bytes do not match its size or SHA-256.
 * - `not_at_version`: the manifest omits a binary whose installed copy is not at `version`.
 * - `staging_failed`: the Agent could not write a binary where it stages it, such as on a full disk.
 * - `update_under_way`: the Agent is already putting another version in place and restarting.
 */
export const updateRefusalReasons = [
  'malformed',
  'wrong_platform',
  'hash_mismatch',
  'not_at_version',
  'staging_failed',
  'update_under_way',
] as const;

export type UpdateRefusalReason = (typeof updateRefusalReasons)[number];

/**
 * The call is accepted: the Agent checked every binary and staged the ones that differ, and will put
 * them in place once the operation it is working on finishes. Answered with HTTP 202.
 */
export const updateAcceptedSchema = z.object({
  /** The instance that took the call. A report from another instance shows the restart happened. */
  instance: instanceIdentitySchema,
  outcome: z.literal('accepted'),
  /**
   * Whether putting the binaries in place restarts the Agent: true when the Agent's own binary is
   * staged, false when only the CLI is.
   */
  restarts: z.boolean(),
  /** The binaries the Agent staged. */
  staged: z.array(z.enum(binaryNames)),
  /** The version the Agent and the CLI are being brought to. */
  version: z.string(),
});

/**
 * Nothing differs: the Agent and the CLI are both at `version`, and the call changed nothing.
 * Answered with HTTP 200. The step that sent the call has succeeded (ADR-0041).
 */
export const updateCurrentSchema = z.object({
  /** The instance that answered. */
  instance: instanceIdentitySchema,
  outcome: z.literal('current'),
  version: z.string(),
});

/** The call is refused and changed nothing. Answered with HTTP 422. */
export const updateRefusedSchema = z.object({
  /** One sentence on what was wrong, naming the binary or field. */
  detail: z.string(),
  /** The instance that answered. */
  instance: instanceIdentitySchema,
  outcome: z.literal('refused'),
  /** One of `updateRefusalReasons` from an Agent at this version; any string from another. */
  reason: z.string(),
});

/**
 * The answer to the update call. The Hub decides by `outcome`, never by the HTTP status. A reader
 * ignores a field it does not know, so these schemas strip unknown keys. A refusal of the
 * `Handspike-Version` header, a missing or malformed one, is the 426 answer of ADR-0040, and a
 * refusal of the credential is the authentication answer, neither of them this shape.
 */
export const updateAnswerSchema = z.discriminatedUnion('outcome', [
  updateAcceptedSchema,
  updateCurrentSchema,
  updateRefusedSchema,
]);

export type UpdateAnswer = z.infer<typeof updateAnswerSchema>;
