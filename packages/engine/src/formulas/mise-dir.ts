import { z } from 'zod';

import { resolvePath } from '../executor/executor.js';
import type { Executor } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import { childPath } from '../executor/path.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import { readOnlyMise } from './mise.js';

const dirInputs = z.strictObject({
  /** The folder, home-relative as `~/…` or absolute. */
  dir: z.string().min(1),
});

export type DirInputs = z.infer<typeof dirInputs>;

/**
 * The files mise reads as a folder's own config, the ones ADR-0022 names. Others it reads, such as
 * `mise.local.toml`, are not the workspace's, so handspike neither trusts nor installs for them.
 */
export const ownConfigNames = ['mise.toml', '.mise.toml', '.tool-versions'];

/**
 * The folder's own mise config files that exist, by the paths a program would name them with: as
 * written, and as the filesystem spells them, since mise prints the real path. The formulas'
 * probes and the workspaces capture both read a folder with it, so the plan and the run agree.
 */
export async function ownConfigs(
  executor: Pick<Executor, 'stat' | 'physicalPath'>,
  dir: string,
): Promise<string[]> {
  const paths: string[] = [];
  for (const name of ownConfigNames) {
    const path = childPath(dir, name);
    if ((await executor.stat(path)) !== null) {
      paths.push(path, await executor.physicalPath(path));
    }
  }
  return paths;
}

/** Runs mise in the folder, which is what makes it read that folder's configs. */
async function runMise(ctx: FormulaContext, dir: string, args: string[]) {
  const result = await ctx.executor.run('mise', args, { cwd: dir });
  if (result === undefined) {
    throw new Error('mise is not installed');
  }
  return result;
}

/** What the probe of `mise.trust` found. */
export type TrustFound = { configured: boolean; trusted: boolean };

/**
 * Makes a mise config line `~/x: trusted` name its path: mise writes the home as `~`.
 */
const expandHome = (path: string, home: string): string =>
  path === '~' ? home : path.startsWith('~/') ? `${home}${path.slice(1)}` : path;

/**
 * The status mise gives the folder itself in `mise trust --show`, which lists the outermost parent
 * with a config first, then each folder down to this one, as `<path>: <status>`; null when no line
 * is for the folder. The folder is named as written and as the filesystem spells it.
 */
export async function trustOf(
  executor: Pick<Executor, 'home' | 'physicalPath'>,
  dir: string,
  stdout: string,
): Promise<string | null> {
  const names = new Set([dir, await executor.physicalPath(dir)]);
  const homes = [executor.home, await executor.physicalPath(executor.home)];
  for (const line of stdout.split('\n')) {
    const match = /^(.+): (\S+)$/.exec(line);
    if (match !== null && homes.some((home) => names.has(expandHome(match[1]!, home)))) {
      return match[2]!;
    }
  }
  return null;
}

/**
 * The folder's own mise config trusted with `mise trust --yes` (ADR-0022). It holds when the folder
 * has no config of its own, since there is nothing to trust, or when mise says the folder is
 * trusted. Trusting lets the config set environment variables and run hooks and tasks, so the
 * planner asks for it only for a workspace declared `trust`. A status other than `trusted` and
 * `untrusted`, such as `ignored`, which is a person's decision, or a folder mise does not list, is
 * a shape it does not know: it fails and trusts nothing.
 */
export const miseTrust: Formula<DirInputs, TrustFound> = {
  name: 'mise.trust',
  version: 2,
  privilege: 'user',
  inputs: dirInputs,
  subject: (inputs) => inputs.dir,
  describe: (inputs) => `mise trust ${inputs.dir}`,
  async probe(ctx, inputs): Promise<Probed<TrustFound>> {
    const dir = resolvePath(ctx.executor, inputs.dir);
    if ((await ownConfigs(ctx.executor, dir)).length === 0) {
      return { known: true, found: { configured: false, trusted: true } };
    }
    const shown = await runMise(ctx, dir, ['trust', '--show']);
    if (shown.code !== 0) {
      return {
        known: false,
        reason: `mise trust --show failed in ${dir}: ${errorLines(shown)}`,
        findings: { dir, code: shown.code, stderr: shown.stderr },
      };
    }
    const status = await trustOf(ctx.executor, dir, shown.stdout);
    if (status !== 'trusted' && status !== 'untrusted') {
      return {
        known: false,
        reason:
          status === null
            ? `mise trust --show does not list ${dir}`
            : `mise says ${dir} is ${status}, not trusted or untrusted`,
        findings: { dir, status, stdout: shown.stdout.slice(0, 500) },
      };
    }
    return { known: true, found: { configured: true, trusted: status === 'trusted' } };
  },
  check: (_inputs, found) => !found.configured || found.trusted,
  drift: {
    recorded: dirInputs,
    record: (inputs) => inputs,
    probe: (ctx, recorded) => miseTrust.probe(readOnlyMise(ctx), recorded),
    holds: (recorded, found, home) => miseTrust.check(recorded, found, home),
  } satisfies Drift<DirInputs, TrustFound, DirInputs>,
  async apply(ctx, inputs) {
    const dir = resolvePath(ctx.executor, inputs.dir);
    const result = await ctx.executor.run('mise', ['trust', '--yes'], { cwd: dir });
    if (result === undefined) {
      return { ok: false, detail: 'mise is not installed' };
    }
    return result.code === 0
      ? { ok: true, detail: `mise trust --yes in ${dir}` }
      : { ok: false, detail: `mise trust in ${dir}: ${errorLines(result)}` };
  },
};

const lsSchema = z.record(
  z.string(),
  z.array(
    z.object({
      version: z.string(),
      requested_version: z.string().optional(),
      installed: z.boolean().optional(),
      source: z.object({ path: z.string().optional() }).optional(),
    }),
  ),
);

/** What the probe of `mise.dir-tools` found: each tool the folder's own config asks for that is not installed. */
export type DirToolsFound = { missing: string[] };

/**
 * The tools the folder's own mise config files request and mise has not installed, as
 * `name@version`, sorted, from what `mise ls --current --json` printed; null when it is not a
 * record of tools. That lists every tool in use, those that parent, global, and other configs
 * request too, so each is kept only when the file that requests it is one of `own`, the paths
 * `ownConfigs` gives.
 */
export function missingOwnTools(stdout: string, own: readonly string[]): string[] | null {
  let json: unknown;
  try {
    json = JSON.parse(stdout || '{}');
  } catch {
    return null;
  }
  const listed = lsSchema.safeParse(json);
  if (!listed.success) {
    return null;
  }
  const missing = Object.entries(listed.data).flatMap(([name, versions]) =>
    versions
      .filter((v) => v.installed !== true && own.includes(v.source?.path ?? ''))
      .map((v) => `${name}@${v.requested_version ?? v.version}`),
  );
  return [...new Set(missing)].toSorted();
}

/**
 * The tools the folder's own mise config files request, installed by name with `mise install
 * <name>@<version>` (ADR-0022). It never runs a bare `mise install`, and never reads `mise ls
 * --local`, because those include the parent and global configs, whose tools belong to the global
 * config's own operations. A folder with no config of its own holds with nothing run. The folder's
 * config must be trusted, which the planner has this operation require.
 */
export const miseDirTools: Formula<DirInputs, DirToolsFound> = {
  name: 'mise.dir-tools',
  version: 2,
  privilege: 'user',
  inputs: dirInputs,
  subject: (inputs) => inputs.dir,
  describe: (inputs) => `mise install the tools ${inputs.dir} asks for`,
  async probe(ctx, inputs): Promise<Probed<DirToolsFound>> {
    const dir = resolvePath(ctx.executor, inputs.dir);
    const own = await ownConfigs(ctx.executor, dir);
    if (own.length === 0) {
      return { known: true, found: { missing: [] } };
    }
    const command = 'mise ls --current --json';
    const result = await runMise(ctx, dir, ['ls', '--current', '--json']);
    if (result.code !== 0) {
      return {
        known: false,
        reason: `${command} failed in ${dir}: ${errorLines(result)}`,
        findings: { dir, code: result.code, stderr: result.stderr },
      };
    }
    const missing = missingOwnTools(result.stdout, own);
    if (missing === null) {
      return {
        known: false,
        reason: `${command} did not print a record of tools`,
        findings: { dir, stdout: result.stdout.slice(0, 500) },
      };
    }
    return { known: true, found: { missing } };
  },
  check: (_inputs, found) => found.missing.length === 0,
  // Offline, so a tool the folder asks for at `latest` is read as what is installed, and a newer
  // release is not drift.
  drift: {
    recorded: dirInputs,
    record: (inputs) => inputs,
    probe: (ctx, recorded) => miseDirTools.probe(readOnlyMise(ctx), recorded),
    holds: (recorded, found, home) => miseDirTools.check(recorded, found, home),
  } satisfies Drift<DirInputs, DirToolsFound, DirInputs>,
  async apply(ctx, inputs, found) {
    const dir = resolvePath(ctx.executor, inputs.dir);
    const args = ['install', ...found.missing];
    const result = await ctx.executor.run('mise', args, { cwd: dir });
    if (result === undefined) {
      return { ok: false, detail: 'mise is not installed' };
    }
    return result.code === 0
      ? { ok: true, detail: `mise ${args.join(' ')} in ${dir}` }
      : { ok: false, detail: `mise ${args.join(' ')} in ${dir}: ${errorLines(result)}` };
  },
};
