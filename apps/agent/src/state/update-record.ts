import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { attemptIdentitySchema } from '@handspike/api/identity.js';
import type { AttemptIdentity } from '@handspike/api/identity.js';
import { completedAttemptsKept } from '@handspike/api/report.js';
import { isSemanticVersion, semanticVersionSchema } from '@handspike/api/version.js';
import { writeFileDurably } from '@handspike/service/durable.js';
import type { Child, Host } from '@loomcli/core';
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
// object, or anything at the path that is not a regular file, such as a FIFO a read would block on,
// is taken as absent and replaced at the next write. An unreadable record never stops
// the Agent: the worst it costs is a step that fails at its bound and is tried again.
//
// Every write goes through `writeFileDurably`, under the state folder's lock.

/** How many completed attempts the record keeps, and every report names. */
export { completedAttemptsKept } from '@handspike/api/report.js';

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
 * Reads the record. Never throws for the file's content: a missing or unreadable file, or anything
 * at `path` that is not a regular file, reads as `{ completed: [] }` without being opened, and each
 * key it cannot read as described above. Throws only when the state folder itself cannot be read.
 */
export function readUpdateRecord(path: string): UpdateRecord {
  let bytes: Buffer;
  try {
    // Opened without following a link and without blocking, and checked on the descriptor it reads
    // from, so a FIFO or other non-file there, even one swapped in after a check, reads as absent.
    const descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      if (!fstatSync(descriptor).isFile()) {
        return { completed: [] };
      }
      bytes = readFileSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    // A file that is missing, or that cannot be read for itself, is absent; a state folder that
    // cannot be read is not.
    accessSync(dirname(path), constants.R_OK | constants.X_OK);
    return { completed: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { completed: [] };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { completed: [] };
  }
  const expected = expectedAttemptSchema.safeParse(
    'expected' in parsed ? parsed.expected : undefined,
  );
  const completed = completedAttemptsSchema.safeParse(
    'completed' in parsed ? parsed.completed : undefined,
  );
  const kept = completed.success ? completed.data.slice(0, completedAttemptsKept) : [];
  return expected.success ? { completed: kept, expected: expected.data } : { completed: kept };
}

// Writes the record whole, its two keys alone.
function writeUpdateRecord(path: string, record: UpdateRecord, platform: NodeJS.Platform): void {
  const text =
    record.expected === undefined
      ? JSON.stringify({ completed: record.completed })
      : JSON.stringify({
          completed: record.completed,
          expected: { attempt: record.expected.attempt, version: record.expected.version },
        });
  writeFileDurably(path, text, platform);
}

// `completed` with `attempt` first, bounded by `completedAttemptsKept`.
function withCompleted(
  completed: readonly AttemptIdentity[],
  attempt: AttemptIdentity,
): readonly AttemptIdentity[] {
  return [attempt, ...completed.filter((each) => each !== attempt)].slice(0, completedAttemptsKept);
}

/** Sets `expected`, keeping `completed`. */
export function expectAttempt(
  path: string,
  expected: ExpectedAttempt,
  platform: NodeJS.Platform,
): void {
  const { completed } = readUpdateRecord(path);
  writeUpdateRecord(path, { completed, expected }, platform);
}

/** Removes `expected`, keeping `completed`, as a set discarded unplaced does. */
export function discardExpected(path: string, platform: NodeJS.Platform): void {
  const { completed, expected } = readUpdateRecord(path);
  if (expected !== undefined) {
    writeUpdateRecord(path, { completed }, platform);
  }
}

/** Puts `attempt` first in `completed`, bounded by `completedAttemptsKept`, and removes `expected`. */
export function completeAttempt(
  path: string,
  attempt: AttemptIdentity,
  platform: NodeJS.Platform,
): void {
  const { completed } = readUpdateRecord(path);
  writeUpdateRecord(path, { completed: withCompleted(completed, attempt) }, platform);
}

/**
 * How long the Agent waits for an installed binary to state its version, in milliseconds. A binary
 * that does not answer in time is killed, and counts as not at any version.
 */
export const versionQueryTimeoutMs = 10_000;

/**
 * The versions `settleAtStart` compares. The Agent is at a version only when both `running` and
 * `installedAgent` are; the CLI is at it when `cli` is (ADR-0041). `readInstalledVersions` of
 * `installed-programs.ts` asks the Agent binary and the CLI beside it with `queryVersion`, each
 * within `versionQueryTimeoutMs`.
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
  paths: AgentStatePaths,
  versions: InstalledVersions,
  platform: NodeJS.Platform,
): { readonly completed: readonly AttemptIdentity[]; readonly completedNow: boolean } {
  const record = readUpdateRecord(paths.update);
  let { completed } = record;
  let completedNow = false;
  if (record.expected !== undefined) {
    const { attempt, version } = record.expected;
    if (
      versions.running === version &&
      versions.installedAgent === version &&
      versions.cli === version
    ) {
      completed = withCompleted(completed, attempt);
      completedNow = true;
    }
    writeUpdateRecord(paths.update, { completed }, platform);
  }
  for (const folder of [paths.incoming, paths.staged]) {
    for (const name of readdirSync(folder)) {
      rmSync(join(folder, name), { force: true, recursive: true });
    }
  }
  return { completed, completedNow };
}

// The version a binary states on its first line of `--version` output, such as
// `handspike-agent v1.2.0`, or `undefined` for output that states none.
function statedVersion(output: string): string | undefined {
  const word = /(?:^|\s)v?(\S+)$/u.exec(output.trim().split('\n')[0]?.trim() ?? '')?.[1];
  return word !== undefined && isSemanticVersion(word) ? word : undefined;
}

/**
 * Asks a binary for its version: runs `command`, the words that start it, with `--version`, and
 * reads the version its first line states. A binary that does not answer within `timeoutMs` is
 * killed with `SIGKILL`. Gives `undefined` for a binary that cannot start, fails, states no
 * version, or does not answer in time.
 */
export async function queryVersion(
  host: Pick<Host, 'spawn'>,
  command: readonly [string, ...string[]],
  timeoutMs = versionQueryTimeoutMs,
): Promise<string | undefined> {
  const [program, ...words] = command;
  let child: Child;
  try {
    child = host.spawn(program, [...words, '--version'], { stderr: 'ignore' });
  } catch {
    return undefined;
  }
  const deadline = setTimeout(() => {
    child.kill('SIGKILL');
    child.abandon();
  }, timeoutMs);
  try {
    const answer = await child.exited;
    return answer.kind === 'exited' && answer.code === 0
      ? statedVersion(answer.stdout.text)
      : undefined;
  } finally {
    clearTimeout(deadline);
  }
}
