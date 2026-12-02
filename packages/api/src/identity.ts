import { z } from 'zod';

// The identities the Hub and the Agent exchange: the Node's, the stable name the Hub addresses it
// by (ADR-0001), and the random ones, none of which names the Node. Each random one is a UUID
// written in lower case, such as `0b3f7c52-6a3e-4c1e-9d55-2f0f6a1b8c4d`, the form
// `crypto.randomUUID` writes, so two writings of one identity never compare unequal.

const lowercaseUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * An instance identity: the random name an Agent process picks when it starts and holds until it
 * exits. Every report and every answer to the update call carries it. It tells two processes apart,
 * for diagnostics; it does not order them, so no step's success rests on it (ADR-0041).
 */
export const instanceIdentitySchema = z.string().regex(lowercaseUuid).brand<'InstanceIdentity'>();

export type InstanceIdentity = z.infer<typeof instanceIdentitySchema>;

/**
 * A log identity: the random name an Agent gives its state-shift log whenever it creates the log
 * from scratch. The Hub keys each entry by the Node, the log identity, and the entry's sequence
 * (ADR-0003), so a log started afresh, with its sequences from 1 again, never collides with the
 * one before it.
 */
export const logIdentitySchema = z.string().regex(lowercaseUuid).brand<'LogIdentity'>();

export type LogIdentity = z.infer<typeof logIdentitySchema>;

/**
 * An attempt identity: the random name the Hub gives one attempt at a step that brings a Node to
 * its version (ADR-0040, ADR-0041). The update call carries it, a reinstall over SSH writes it into
 * the Agent's state, and once the Agent has completed the attempt every report names it, for as long
 * as it stays among the completed attempts the update record keeps. A step succeeds only on a report
 * naming its attempt.
 */
export const attemptIdentitySchema = z.string().regex(lowercaseUuid).brand<'AttemptIdentity'>();

export type AttemptIdentity = z.infer<typeof attemptIdentitySchema>;

/**
 * A run identity: the random name the Hub gives a run when it plans it (ADR-0044). The push, the
 * withdrawal, and every `run` and `operation` entry name it, so a run's statuses find its record on
 * the Hub.
 */
export const runIdentitySchema = z.string().regex(lowercaseUuid).brand<'RunIdentity'>();

export type RunIdentity = z.infer<typeof runIdentitySchema>;

/**
 * A Node identity: the stable name the Hub addresses a Node by (ADR-0001), written as one DNS label
 * in lower case, such as `node-a`: letters, digits, and inner hyphens, at most 63 characters. One
 * writing per name, so two writings of one Node never compare unequal.
 */
export const nodeIdentitySchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u)
  .brand<'NodeIdentity'>();

export type NodeIdentity = z.infer<typeof nodeIdentitySchema>;

/** A new instance identity, random for each Agent process. */
export function newInstanceIdentity(): InstanceIdentity {
  return instanceIdentitySchema.parse(crypto.randomUUID());
}

/** A new log identity, random for each state-shift log an Agent creates. */
export function newLogIdentity(): LogIdentity {
  return logIdentitySchema.parse(crypto.randomUUID());
}

/** A new attempt identity, random for each attempt the Hub makes at a step. */
export function newAttemptIdentity(): AttemptIdentity {
  return attemptIdentitySchema.parse(crypto.randomUUID());
}

/** A new run identity, random for each run the Hub plans. */
export function newRunIdentity(): RunIdentity {
  return runIdentitySchema.parse(crypto.randomUUID());
}
