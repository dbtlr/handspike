import { z } from 'zod';

import { errorLines } from '../executor/output.js';
import type { Formula, FormulaContext, Probed } from '../formula/formula.js';

const miseInputs = z.strictObject({
  /** As mise names it: `node`, `npm:skills`. */
  name: z.string().min(1),
  /** A pin mise reads, such as `22` or `1.4.5`, or `latest`. */
  version: z.string().min(1),
});

export type MiseInputs = z.infer<typeof miseInputs>;

/** One installed version of a tool, and what a config asked for when it is the one in use. */
export type InstalledVersion = { version: string; requested: string | null };

/** What `mise ls --json` and `mise outdated --json` say about one tool. */
export type MiseFound = {
  installed: InstalledVersion[];
  /** Set when mise reports a newer release than the one installed. */
  outdated: { current: string | null; latest: string | null } | null;
};

const lsSchema = z.record(
  z.string(),
  z.array(
    z.object({
      version: z.string(),
      requested_version: z.string().optional(),
      installed: z.boolean().optional(),
    }),
  ),
);

const outdatedSchema = z.record(
  z.string(),
  z.object({ current: z.string().nullish(), latest: z.string().nullish() }),
);

/** What one `mise` read gave: its JSON, or why it is not a shape the formula knows. */
type Read<T> = { ok: true; data: T } | { ok: false; reason: string; findings: unknown };

/** Runs `mise <args>` in the home folder and reads its JSON through `schema`. */
async function readJson<T>(
  ctx: FormulaContext,
  args: string[],
  schema: z.ZodType<T>,
): Promise<Read<T>> {
  const command = `mise ${args.join(' ')}`;
  const result = await ctx.executor.run('mise', args, { cwd: ctx.executor.home });
  if (result === undefined) {
    throw new Error('mise is not installed');
  }
  if (result.code !== 0) {
    return {
      ok: false,
      reason: `${command} failed: ${errorLines(result)}`,
      findings: { command, code: result.code, stderr: result.stderr },
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout || '{}');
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
        reason: `${command} printed JSON that is not a record of tools: ${parsed.error.message}`,
        findings: { command, stdout: result.stdout.slice(0, 500) },
      };
}

/**
 * True when an installed version fits the pin: it is the pin or a release of it, so `22` is
 * satisfied by `22.4.1` and not by `220.0.0`, or a config asked mise for exactly the pin. The
 * planner uses it on what capture saw, `mise ls --global --json`, which lists only the version in
 * use; the check uses it on what the probe found, `mise ls --json`, which lists every installed
 * one. So the planner may plan a tool whose check then finds a fitting version and holds.
 */
export function pinHolds(pin: string, installed: InstalledVersion): boolean {
  return (
    pin === 'latest' ||
    installed.version === pin ||
    installed.version.startsWith(`${pin}.`) ||
    installed.requested === pin
  );
}

const hasPin = (inputs: MiseInputs, found: MiseFound): boolean =>
  found.installed.some((v) => pinHolds(inputs.version, v));

/** `mise <verb> <specs>` in the home folder, or why it did not work. */
async function runMise(
  ctx: FormulaContext,
  verb: 'install' | 'upgrade',
  specs: string[],
): Promise<{ ok: boolean; detail: string }> {
  const args = [verb, ...specs];
  const result = await ctx.executor.run('mise', args, { cwd: ctx.executor.home });
  if (result === undefined) {
    return { ok: false, detail: 'mise is not installed' };
  }
  return result.code === 0
    ? { ok: true, detail: `mise ${args.join(' ')}` }
    : { ok: false, detail: `mise ${args.join(' ')}: ${errorLines(result)}` };
}

/**
 * One tool installed at one version with mise (ADR-0017, ADR-0020). A pin holds when an installed
 * version is that release or a release of it; `latest` holds when the tool is installed and `mise
 * outdated` does not list it. A pinned tool is never upgraded, since only `latest` follows
 * releases. Installs share one `mise install` and upgrades share one `mise upgrade`.
 */
export const miseTool: Formula<MiseInputs, MiseFound> = {
  name: 'mise.tool',
  version: 1,
  privilege: 'user',
  inputs: miseInputs,
  subject: (inputs) => inputs.name,
  describe: (inputs) =>
    inputs.version === 'latest'
      ? `mise latest ${inputs.name}`
      : `mise install ${inputs.name}@${inputs.version}`,
  async probe(ctx, inputs): Promise<Probed<MiseFound>> {
    const { home } = ctx.executor;
    const listed = await ctx.memo(`mise:ls:${home}`, () =>
      readJson(ctx, ['ls', '--json'], lsSchema),
    );
    if (!listed.ok) {
      return { known: false, reason: listed.reason, findings: listed.findings };
    }
    const installed = (listed.data[inputs.name] ?? [])
      .filter((v) => v.installed === true)
      .map((v) => ({ version: v.version, requested: v.requested_version ?? null }));
    if (inputs.version !== 'latest') {
      return { known: true, found: { installed, outdated: null } };
    }
    const outdated = await ctx.memo(`mise:outdated:${home}`, () =>
      readJson(ctx, ['outdated', '--json'], outdatedSchema),
    );
    if (!outdated.ok) {
      return { known: false, reason: outdated.reason, findings: outdated.findings };
    }
    const behind = outdated.data[inputs.name];
    return {
      known: true,
      found: {
        installed,
        outdated:
          behind === undefined
            ? null
            : { current: behind.current ?? null, latest: behind.latest ?? null },
      },
    };
  },
  check: (inputs, found) =>
    hasPin(inputs, found) && (inputs.version !== 'latest' || found.outdated === null),
  apply: (ctx, inputs, found) => miseTool.applyMany!(ctx, [{ inputs, found }]),
  async applyMany(ctx, items) {
    // A tool with no version that fits is installed at its pin; one that has it is behind, so upgraded.
    const toInstall = items.filter((i) => !hasPin(i.inputs, i.found));
    const toUpgrade = items.filter((i) => hasPin(i.inputs, i.found));
    const ran = [];
    if (toInstall.length > 0) {
      ran.push(
        await runMise(
          ctx,
          'install',
          toInstall.map((i) => `${i.inputs.name}@${i.inputs.version}`),
        ),
      );
    }
    if (toUpgrade.length > 0) {
      ran.push(
        await runMise(
          ctx,
          'upgrade',
          toUpgrade.map((i) => i.inputs.name),
        ),
      );
    }
    return { ok: ran.every((r) => r.ok), detail: ran.map((r) => r.detail).join('; ') };
  },
};
