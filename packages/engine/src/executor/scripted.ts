import type { Executor, RunOptions, RunResult } from './executor.js';
import { createLocalExecutor } from './local.js';

/** A scripted program: what it answers to the arguments, or undefined when it cannot start. */
export type ScriptedProgram = (
  args: readonly string[],
  options?: RunOptions,
) => RunResult | undefined;

/**
 * For tests: an executor whose file methods act on the real filesystem, under a temporary `home`,
 * and whose programs are scripted by name. A program not in `programs` resolves `undefined`, even one
 * every object inherits, such as `toString`,, as
 * one that is not installed does. `calls` records every run as `[program, ...args]`, in order.
 */
export function scriptedExecutor(
  home: string,
  programs: Record<string, ScriptedProgram> = {},
): Executor & { calls: string[][] } {
  const calls: string[][] = [];
  const executor = createLocalExecutor(home, async (program, args, options) => {
    calls.push([program, ...args]);
    return Object.hasOwn(programs, program) ? programs[program]?.(args, options) : undefined;
  });
  return { ...executor, calls };
}
