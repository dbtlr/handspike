import { attemptIdentitySchema } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { semanticVersionSchema } from '@handspike/api/version.js';
import { z } from 'zod';

import type { AgentStatePaths } from './folder.js';

// The update record: `update.json` in the state folder. It carries attempt identities across the
// restart that completes them (ADR-0041). Every version reads it and none moves it aside. It is
// not an add-only file: its shape is closed and frozen, and no version adds, removes, or retypes a
// key. A reader ignores any other key, and a write writes these two alone:
//
//   {
//     "expected": { "attempt": "<uuid>", "version": "<semver>" },
//     "completed": ["<uuid>", ...]
//   }
//
// - `expected` is the attempt the Agent is to complete and the version it brings the Node to. The
//   update call writes it when it accepts a call and stages a set, superseding any earlier one and
//   the set staged with it. The reinstall of ADR-0040 step 2 writes it through `expect-attempt`, run
//   by the Hub as the managed account after the binaries are in place and before the service
//   starts. No other writer exists.
// - `completed` is the attempts the Agent completed most recently, newest first, at most
//   `completedAttemptsKept`. Completing an attempt puts it first, moving it there when it is
//   already listed; an attempt leaves the list only when later ones push it past the bound. Every
//   report names the whole list.
//
// A reader that cannot read `expected` takes it as absent, and one that cannot read `completed`
// takes it as an empty list. A file it cannot read at all, such as one that is not JSON or not an
// object, is taken as absent and written afresh at the next write. An unreadable record never stops
// the Agent: the worst it costs is a step that fails at its bound and is tried again.
//
// Every write goes through `writeFileDurably`, under the state folder's lock.

/** How many completed attempts the record keeps, and every report names. */
export const completedAttemptsKept = 8;

/** The attempt the Agent is to complete. */
export const expectedAttemptSchema = z.object({
  attempt: attemptIdentitySchema,
  /** The version the attempt brings the Agent and the CLI to. */
  version: semanticVersionSchema,
});

export type ExpectedAttempt = z.infer<typeof expectedAttemptSchema>;

/** The completed attempts, newest first. A reader keeps the first `completedAttemptsKept`. */
export const completedAttemptsSchema = z.array(attemptIdentitySchema);

/** The record as every version reads it. */
export type UpdateRecord = {
  readonly expected?: ExpectedAttempt;
  readonly completed: readonly AttemptIdentity[];
};

/**
 * Reads the record. Never throws for the file's content: a missing or unreadable file reads as
 * `{ completed: [] }`, and each key it cannot read as described above. Throws only when the state
 * folder itself cannot be read.
 */
export function readUpdateRecord(_path: string): UpdateRecord {
  throw new Error('not implemented');
}

/** Sets `expected`, keeping `completed`. */
export function expectAttempt(
  _path: string,
  _expected: ExpectedAttempt,
  _platform: NodeJS.Platform,
): void {
  throw new Error('not implemented');
}

/** Puts `attempt` first in `completed`, bounded by `completedAttemptsKept`, and removes `expected`. */
export function completeAttempt(
  _path: string,
  _attempt: AttemptIdentity,
  _platform: NodeJS.Platform,
): void {
  throw new Error('not implemented');
}

/**
 * How long the Agent waits for an installed binary to state its version, in milliseconds. A binary
 * that does not answer in time is killed, and counts as not at any version.
 */
export const versionQueryTimeoutMs = 10_000;

/**
 * The versions `settleAtStart` compares. The Agent is at a version only when both `running` and
 * `installedAgent` are; the CLI is at it when `cli` is (ADR-0041). The installed binaries are asked
 * for their version with a time limit of `versionQueryTimeoutMs`.
 */
export type InstalledVersions = {
  /** The running Agent's own version. */
  readonly running: string;
  /** The version the installed Agent binary states, or `undefined` when it states none in time. */
  readonly installedAgent: string | undefined;
  /**
   * The version the installed CLI states, or `undefined` when no CLI is installed or it states none
   * in time.
   */
  readonly cli: string | undefined;
};

/**
 * At start, under the lock: when `expected` names a version that the Agent and the CLI are both at,
 * records it completed; otherwise discards it, since a crash left its set unplaced. Either way
 * removes the contents of `paths.incoming` and `paths.staged`. Returns the completed attempts every
 * report names, and whether
 * it completed one now, in which case the Agent reports promptly (ADR-0041).
 */
export function settleAtStart(
  _paths: AgentStatePaths,
  _versions: InstalledVersions,
  _platform: NodeJS.Platform,
): { readonly completed: readonly AttemptIdentity[]; readonly completedNow: boolean } {
  throw new Error('not implemented');
}
