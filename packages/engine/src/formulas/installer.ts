import { z } from 'zod';

import { errorLines } from '../executor/output.js';
import type { Drift, Formula } from '../formula/formula.js';
import { adapters } from '../harness/index.js';
import { readOnlyMise } from './mise.js';

/** mise's own installer (mise.jdx.dev): it puts the binary in ~/.local/bin. */
export const miseInstaller = 'curl -fsSL https://mise.run | sh';

const installerInputs = z.strictObject({
  /** The tool, as the formula's own table names it: `mise`, or a harness such as `claude`. */
  tool: z.string().min(1),
});

export type InstallerInputs = z.infer<typeof installerInputs>;

/** The program that shows the tool is installed, and the vendor's command that installs it. */
type Installer = { program: string; command: string };

/**
 * The tools this formula can install, built from handspike's own code: mise's installer, and the
 * installer of each harness adapter that installs by script. The inputs never name a program or a
 * command, so a plan cannot make this formula run anything but what handspike ships (ADR-0017).
 */
const installers: ReadonlyMap<string, Installer> = new Map([
  ['mise', { program: 'mise', command: miseInstaller }],
  ...adapters.flatMap((adapter): [string, Installer][] =>
    adapter.install.via === 'script'
      ? [[adapter.name, { program: adapter.cli.program, command: adapter.install.command }]]
      : [],
  ),
]);

/** What the probe found: whether the tool's program starts. */
export type InstallerFound = { installed: boolean };

/**
 * One tool installed with its vendor's own installer, the one shell handspike runs (ADR-0017):
 * `bash -c` over a fixed command. It is installed when its program answers `--version`; a program
 * that answers with an error is a shape it does not know, and fails untouched. The executor's
 * `PATH` holds `~/.local/bin`, so a tool the installer has just put there is found at once.
 */
export const installerTool: Formula<InstallerInputs, InstallerFound> = {
  name: 'installer.tool',
  version: 2,
  privilege: 'user',
  inputs: installerInputs,
  subject: (inputs) => inputs.tool,
  describe: (inputs) => `install ${inputs.tool} with its own installer`,
  async probe(ctx, inputs) {
    const installer = installers.get(inputs.tool);
    if (installer === undefined) {
      return {
        known: false,
        reason: `${inputs.tool} is not a tool this formula knows how to install`,
        findings: { tool: inputs.tool, known: [...installers.keys()] },
      };
    }
    const result = await ctx.executor.run(installer.program, ['--version'], {
      cwd: ctx.executor.home,
    });
    if (result === undefined) {
      return { known: true, found: { installed: false } };
    }
    if (result.code !== 0) {
      return {
        known: false,
        reason: `${installer.program} is there, but --version failed: ${errorLines(result)}`,
        findings: { program: installer.program, code: result.code, stderr: result.stderr },
      };
    }
    return { known: true, found: { installed: true } };
  },
  check: (_inputs, found) => found.installed,
  // Re-checking runs the program as the probe does, with mise offline and never installing, so
  // `mise --version` fetches no release list (ADR-0032).
  drift: {
    recorded: installerInputs,
    record: (inputs) => inputs,
    probe: (ctx, recorded) => installerTool.probe(readOnlyMise(ctx), recorded),
    holds: (recorded, found, home) => installerTool.check(recorded, found, home),
  } satisfies Drift<InstallerInputs, InstallerFound, InstallerInputs>,
  async apply(ctx, inputs) {
    // The probe knew the tool, so the table has it.
    const { command } = installers.get(inputs.tool)!;
    const result = await ctx.executor.run('/bin/bash', ['-c', command], { cwd: ctx.executor.home });
    if (result === undefined) {
      return { ok: false, detail: 'bash is not installed' };
    }
    if (result.code !== 0) {
      return { ok: false, detail: `${inputs.tool}: ${errorLines(result)}` };
    }
    return { ok: true, detail: `ran ${command}` };
  },
};
