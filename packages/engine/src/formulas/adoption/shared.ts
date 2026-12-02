import { z } from 'zod';

import type { Executor, RunOptions, RunResult } from '../../executor/executor.js';
import { errorLines } from '../../executor/output.js';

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
