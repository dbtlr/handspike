import type { z } from 'zod';

import { errorLines } from '../executor/output.js';
import type { FormulaContext } from '../formula/formula.js';

/** What one program read gave: its JSON, or why it is not a shape the formulas know. */
export type Read<T> = { ok: true; data: T } | { ok: false; reason: string; findings: unknown };

/** How a reader treats the program's output. */
export type ReadOptions = {
  /** What the failure reason calls the shape it wanted, after "printed JSON": `in a shape handspike does not know`. */
  shape: string;
  /** Read empty output as this value. Absent, empty output is not JSON and the read fails. */
  whenEmpty?: unknown;
};

/**
 * Runs `<program> <args>` in the home folder and reads its whole output as JSON through `schema`.
 * Throws when the program is not installed. A program may print progress lines to stderr, which
 * never mixes with the JSON on stdout.
 */
export async function readJson<T>(
  ctx: FormulaContext,
  program: string,
  args: string[],
  schema: z.ZodType<T>,
  options: ReadOptions,
): Promise<Read<T>> {
  const command = `${program} ${args.join(' ')}`;
  const result = await runIn(ctx, program, ctx.executor.home, args);
  if (result.code !== 0) {
    return {
      ok: false,
      reason: `${command} failed: ${errorLines(result)}`,
      findings: { command, code: result.code, stderr: result.stderr },
    };
  }
  let json: unknown;
  try {
    json =
      result.stdout === '' && 'whenEmpty' in options
        ? options.whenEmpty
        : JSON.parse(result.stdout);
  } catch {
    return {
      ok: false,
      reason: `${command} did not print JSON`,
      findings: { command, stdout: result.stdout.slice(0, 500) },
    };
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        reason: `${command} printed JSON ${options.shape}: ${parsed.error.message}`,
        findings: { command, stdout: result.stdout.slice(0, 500) },
      };
}

/** Runs `<program> <args>` in `cwd` and gives its result. Throws when the program is not installed. */
export async function runIn(ctx: FormulaContext, program: string, cwd: string, args: string[]) {
  const result = await ctx.executor.run(program, args, { cwd });
  if (result === undefined) {
    throw new Error(`${program} is not installed`);
  }
  return result;
}

/** Runs `<program> <args>` in the home folder, or says why it did not work. */
export async function runProgram(
  ctx: FormulaContext,
  program: string,
  args: string[],
): Promise<{ ok: boolean; detail: string }> {
  const result = await ctx.executor.run(program, args, { cwd: ctx.executor.home });
  if (result === undefined) {
    return { ok: false, detail: `${program} is not installed` };
  }
  return result.code === 0
    ? { ok: true, detail: `${program} ${args.join(' ')}` }
    : { ok: false, detail: `${program} ${args.join(' ')}: ${errorLines(result)}` };
}
