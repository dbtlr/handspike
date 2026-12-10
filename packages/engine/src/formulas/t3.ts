import { z } from 'zod';

import { resolvePath } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import type { Formula, Probed } from '../formula/formula.js';
import { askT3Project, t3AddArgs, t3Path } from '../workspace/t3.js';

const projectInputs = z.strictObject({
  /** The workspace folder, home-relative as `~/…` or absolute. */
  dir: z.string().min(1),
  /** The project's name in T3 Code. */
  title: z.string().min(1),
});

export type ProjectInputs = z.infer<typeof projectInputs>;

/** What the probe found: whether T3 Code already holds the folder as a project. */
export type ProjectFound = { project: boolean };

/**
 * One workspace folder held as a T3 Code project (ADR-0026), added with `t3 project add`. The
 * program is the one the T3 Code app installs at `~/.t3/bin/t3`; the inputs never name one, so a
 * plan cannot make this formula run anything else (ADR-0017). T3 has no project list, so the probe
 * asks for the folder's threads: success is a project, and "No T3 Code project matches" is not one.
 * Any other answer, such as a stopped server, or a Node without the program, is a shape it does not
 * know and fails untouched. A project that is there under another title is left as it is, because
 * handspike never renames or reconfigures a T3 Code project, and the title is used only to add one.
 */
export const t3Project: Formula<ProjectInputs, ProjectFound> = {
  name: 't3.project',
  version: 1,
  privilege: 'user',
  inputs: projectInputs,
  subject: (inputs) => inputs.dir,
  describe: (inputs) => `t3 project add ${inputs.dir} --title ${inputs.title}`,
  async probe(ctx, inputs): Promise<Probed<ProjectFound>> {
    const program = resolvePath(ctx.executor, t3Path);
    if ((await ctx.executor.stat(program, { follow: true }))?.type !== 'file') {
      return {
        known: false,
        reason: `T3 Code's program is not at ${t3Path}`,
        findings: { program },
      };
    }
    const dir = resolvePath(ctx.executor, inputs.dir);
    const answer = await askT3Project(
      (command, args) => ctx.executor.run(command, args, { cwd: ctx.executor.home }),
      program,
      dir,
    );
    if (answer.kind === 'cannot-start') {
      return {
        known: false,
        reason: `${t3Path} cannot start`,
        findings: { program },
      };
    }
    if (answer.kind === 'project') {
      return { known: true, found: { project: answer.project } };
    }
    const listed = answer.result;
    return {
      known: false,
      reason: `t3 could not say whether ${dir} is a project: ${errorLines(listed)}`,
      findings: { program, dir, code: listed.code, stderr: listed.stderr },
    };
  },
  check: (_inputs, found) => found.project,
  async apply(ctx, inputs) {
    const program = resolvePath(ctx.executor, t3Path);
    const args = t3AddArgs(resolvePath(ctx.executor, inputs.dir), inputs.title);
    const result = await ctx.executor.run(program, args, { cwd: ctx.executor.home });
    if (result === undefined) {
      return { ok: false, detail: `${t3Path} cannot start` };
    }
    return result.code === 0
      ? { ok: true, detail: `t3 ${args.join(' ')}` }
      : { ok: false, detail: `t3 ${args.join(' ')}: ${errorLines(result)}` };
  },
};
