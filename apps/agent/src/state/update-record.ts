import type { AttemptIdentity } from '@handspike/api/identity.js';

import type { AgentStatePaths } from './folder.js';

// The update record: `update.json` in the state folder, an add-only file (`./add-only-file.ts`), so
// every version reads it and none moves it aside. It carries an attempt identity across the restart
// that completes it (ADR-0041). Its keys, as this version writes them:
//
//   {
//     "expected": { "attempt": "<uuid>", "version": "<semver>", "source": "update_call" | "reinstall" },
//     "completed": { "attempt": "<uuid>", "version": "<semver>", "at": "<instant>" }
//   }
//
// - `expected` is the attempt the Agent is to complete. The update call writes it when it stages a
//   set, with `source` `update_call`, replacing any earlier one and the set staged with it. The
//   reinstall of ADR-0040 step 2 writes it through `expect-attempt`, run by the Hub as the managed
//   account after the binaries are in place and before the service starts, with `source`
//   `reinstall`. No other writer exists.
// - `completed` is the last attempt the Agent completed. Every report names its `attempt`.
//
// Both are written whole, through `writeAddOnlyFile`, under the state folder's lock.

/** Who wrote the expected attempt. */
export type AttemptSource = 'reinstall' | 'update_call';

export type ExpectedAttempt = {
  readonly attempt: AttemptIdentity;
  /** The version the attempt brings the Agent and the CLI to. */
  readonly version: string;
  readonly source: AttemptSource;
};

export type CompletedAttempt = {
  readonly attempt: AttemptIdentity;
  readonly version: string;
  /** When the Agent recorded it complete, in `toISOString` form. */
  readonly at: string;
};

/** The record as this version reads it; keys it does not know are kept by every write. */
export type UpdateRecord = {
  readonly expected?: ExpectedAttempt;
  readonly completed?: CompletedAttempt;
};

/** What an unreadable update record tells the operator to do. */
export const updateRecordRemedy =
  'Restore the file from a backup, or remove it; the Hub then brings the Node to its version again.';

/**
 * Reads the record. A missing file reads as `{}`. Throws `AddOnlyFileUnreadableError` for a file
 * that is not an add-only object, and the same error, naming the key, for an `expected` or
 * `completed` this version cannot read.
 */
export function readUpdateRecord(_path: string): UpdateRecord {
  throw new Error('not implemented');
}

/** Sets `expected`, keeping `completed` and every key this version does not know. */
export function expectAttempt(_path: string, _expected: ExpectedAttempt): void {
  throw new Error('not implemented');
}

/** Sets `completed` and removes `expected`, keeping every key this version does not know. */
export function completeAttempt(_path: string, _completed: CompletedAttempt): void {
  throw new Error('not implemented');
}

/** The versions `settleAtStart` compares. */
export type InstalledVersions = {
  /** The running Agent's own version. */
  readonly agent: string;
  /** The version the installed CLI reports, or `undefined` when no CLI is installed or it does not answer. */
  readonly cli: string | undefined;
};

/**
 * At start, under the lock: when `expected` names the version both the running Agent and the
 * installed CLI are at, records it completed; otherwise discards it, since a crash left its set
 * unplaced. Either way removes `paths.staged`'s contents. Returns the attempt to name in reports:
 * the completed one, or `undefined` when the Agent has completed none.
 */
export function settleAtStart(
  _paths: AgentStatePaths,
  _versions: InstalledVersions,
  _now: string,
): AttemptIdentity | undefined {
  throw new Error('not implemented');
}
