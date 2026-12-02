import { z } from 'zod';

import type { Executor, RunOptions, RunResult } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';
import type { Probed } from '../../formula/formula.js';

// What the adoption formulas share: their input schemas, and the native programs they read an
// owner with and run a change through. The Hub carries these formulas out over SSH while it makes a
// machine a Node (ADR-0033), each through the executor of the account its doc comment names.

/** A local account's name, as every adoption formula takes it. */
export const accountName = z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/);

/** The operating system of the machine, which picks the native programs a formula runs. */
export const systemName = z.enum(['linux', 'macos']);

export type SystemName = z.infer<typeof systemName>;

/** An absolute path, as an input names a file on the machine. */
export const absolutePath = z.string().startsWith('/');

/**
 * The name of the account that owns the entry at `path`, from the native `stat` (`stat -c %U` on
 * Linux, `stat -f %Su` on macOS), which reports a link's own owner. Throws when `stat` cannot run or
 * fails, since the owner is a fact the formula cannot go on without.
 */
export async function ownerOf(
  executor: Executor,
  system: SystemName,
  path: string,
): Promise<string> {
  const args = system === 'linux' ? ['-c', '%U', path] : ['-f', '%Su', path];
  const result = await mustRun(executor, 'stat', args);
  return result.stdout.trim();
}

/**
 * An unknown shape unless `folder`, unfollowed, is a folder root owns that neither its group nor
 * others can write; undefined when it is. A file written into a folder anyone else can change, or
 * through a link, could be swapped or land elsewhere: the sudoers folder, or a home's parent.
 */
export async function trustedFolder(
  executor: Executor,
  system: SystemName,
  folder: string,
): Promise<Probed<never> | undefined> {
  const info = await executor.stat(folder);
  if (info === null || info.type !== 'directory') {
    return {
      known: false,
      reason: `${folder} is ${info === null ? 'missing' : `a ${info.type}`}, not a folder`,
      findings: { folder, type: info?.type ?? null, linkTarget: info?.linkTarget ?? null },
    };
  }
  const owner = await ownerOf(executor, system, folder);
  if (owner !== 'root' || (info.mode & 0o022) !== 0) {
    return {
      known: false,
      reason: `${folder} is owned by ${owner} at mode ${(info.mode & 0o777).toString(8)}, not root's alone to write`,
      findings: { folder, owner, mode: info.mode & 0o777 },
    };
  }
  // On macOS an access control list can grant what the mode bits do not; one that allows anything
  // is refused, and one that only denies is kept. On Linux a POSIX list's mask shows in the group
  // bits, which the check above already reads.
  if (system === 'macos') {
    const listed = await mustRun(executor, 'ls', ['-lde', folder]);
    const allows = listed.stdout.split('\n').filter((line) => /^\s*\d+: .* allow /u.test(line));
    if (allows.length > 0) {
      return {
        known: false,
        reason: `${folder} has an access control list that allows: ${allows.map((line) => line.trim()).join('; ')}`,
        findings: { folder, acl: allows.map((line) => line.trim()) },
      };
    }
  }
  return undefined;
}

/**
 * Runs a program that must succeed. Throws, naming the call and the end of its output, when it
 * cannot start or exits non-zero, so `runOperations` fails the operation with that message.
 */
export async function mustRun(
  executor: Executor,
  program: string,
  args: readonly string[],
  options?: RunOptions,
): Promise<RunResult> {
  const result = await executor.run(program, args, options);
  const call = [program, ...args].join(' ');
  if (result === undefined) {
    throw new Error(`${call} could not run: ${program} is not installed`);
  }
  if (result.code !== 0) {
    throw new Error(`${call} failed: ${errorLines(result)}`);
  }
  return result;
}
