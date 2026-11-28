import { z } from 'zod';

import { resolvePath } from '../executor/executor.js';
import type { Executor, RunResult } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import { childPath } from '../executor/path.js';
import type { Formula, FormulaContext, Probed } from '../formula/formula.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import {
  adapterOfAgent,
  agentSkillDirs,
  cliLabel,
  everySkillsDir,
  sharedSkillsDir,
} from './skilldirs.js';
import { skillName, skillsFolder } from './skillfolder.js';

/** `https://github.com/owner/repo(.git)` and `owner/repo` name the same source, as the lock records it. */
export function sourceKey(source: string): string {
  return source
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
}

const cliSkillInputs = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('present'),
    skill: skillName,
    /** As the layers declare it: `owner/repo` or a URL. */
    source: z.string().min(1),
    /** The skills CLI's `--agent` names the skill is installed for. */
    agents: z.array(z.string().min(1)).min(1),
  }),
  z.object({ state: z.literal('absent'), skill: skillName }),
]);

export type CliSkillInputs = z.infer<typeof cliSkillInputs>;

/** What the skills CLI lists for the skill, and which folders hold or must be cleared. */
export type CliSkillFound = {
  listed: { source: string | null; agents: string[] } | null;
  /** Present: the declared agents whose folder holds the CLI's copy. */
  held: string[];
  /** Absent: the folders of the CLI's copies, home-relative. */
  copies: string[];
};

/** The skills CLI sends usage telemetry unless told not to; handspike turns it off. */
const telemetryOff = { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' };

/**
 * Runs `skills <args>` through mise, naming the tool, so it runs once no layer declares a CLI skill
 * and mise no longer lists it (ADR-0017). A mise that cannot start fails the operation.
 */
async function runSkills(ctx: FormulaContext, args: string[]): Promise<RunResult> {
  const result = await ctx.executor.run('mise', ['exec', 'npm:skills', '--', 'skills', ...args], {
    cwd: ctx.executor.home,
    env: telemetryOff,
  });
  if (result === undefined) {
    throw new Error('mise is not installed');
  }
  return result;
}

const listSchema = z.array(
  z.object({
    name: z.string(),
    agents: z.array(z.string()),
    source: z.string().nullable(),
  }),
);

type Listed = z.infer<typeof listSchema>[number];

/** What one read of the CLI gave: its answer, or why it is not a shape the formula knows. */
type Read<T> = { ok: true; data: T } | { ok: false; reason: string; findings: unknown };

/** `skills list -g --json`, read through its schema. */
async function readList(ctx: FormulaContext): Promise<Read<Listed[]>> {
  const command = 'skills list -g --json';
  const result = await ctx.memo(`skills:list:${ctx.executor.home}`, () =>
    runSkills(ctx, ['list', '-g', '--json']),
  );
  if (result.code !== 0) {
    return {
      ok: false,
      reason: `${command} failed: ${errorLines(result)}`,
      findings: { command, code: result.code, stderr: result.stderr },
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    return {
      ok: false,
      reason: `${command} did not print JSON`,
      findings: { command, stdout: result.stdout.slice(0, 500) },
    };
  }
  const parsed = listSchema.safeParse(json);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : {
        ok: false,
        reason: `${command} printed JSON that is not a list of skills: ${parsed.error.message}`,
        findings: { command, stdout: result.stdout.slice(0, 500) },
      };
}

const unknown = (read: { reason: string; findings: unknown }): Probed<never> => ({
  known: false,
  reason: read.reason,
  findings: read.findings,
});

/** True when a folder is at the agent's own skills folder or the shared one, following links. */
async function agentHoldsFolder(
  executor: Executor,
  agent: string,
  skill: string,
): Promise<boolean> {
  const adapter = adapterOfAgent(agent)!;
  for (const dir of agentSkillDirs(adapter)) {
    const info = await executor.stat(resolvePath(executor, childPath(dir, skill)), {
      follow: true,
    });
    if (info?.type === 'directory') {
      return true;
    }
  }
  return false;
}

/** The skill folders a removal clears that are not the CLI's copy, which make its shape unknown. */
type Foreign = { dir: string; type: string; linkTarget: string | null };

/**
 * Sorts the folders of a skill's name in every harness's skills folder: the CLI's copies, which
 * its removal clears; folders handspike installed, which `skills.folder` owns and a removal only
 * saves; and anything else, which is not the CLI's to clear. A copy is the shared folder, a link
 * to it, or a folder the CLI itself lists for the agent that reads that folder.
 */
async function sortFolders(
  executor: Executor,
  skill: string,
  listed: Listed | undefined,
): Promise<{ copies: string[]; foreign: Foreign[] }> {
  const shared = resolvePath(executor, childPath(sharedSkillsDir, skill));
  const sharedReal = await executor.physicalPath(shared, { follow: true });
  const copies: string[] = [];
  const foreign: Foreign[] = [];
  for (const dir of everySkillsDir) {
    const home = childPath(dir, skill);
    const path = resolvePath(executor, home);
    const info = await executor.stat(path);
    if (info === null) {
      continue;
    }
    const isCopy = async (): Promise<boolean> => {
      if (info.type === 'symlink') {
        return (await executor.physicalPath(path, { follow: true })) === sharedReal;
      }
      const owners = adapters.filter((a) => a.ownSkillsDir === dir);
      return (
        listed !== undefined &&
        (path === shared ||
          (owners.length > 0 &&
            owners.every((a) => listed.agents.includes(cliLabel(a.skillsAgent) ?? ''))))
      );
    };
    if (info.type !== 'symlink' && info.type !== 'directory') {
      foreign.push({ dir: home, type: info.type, linkTarget: info.linkTarget });
    } else if (
      info.type === 'directory' &&
      (await executor.stat(childPath(path, SKILL_MARKER))) !== null
    ) {
      // handspike's own folder: `skills.folder` replaces or removes it.
    } else if (await isCopy()) {
      copies.push(home);
    } else {
      foreign.push({ dir: home, type: info.type, linkTarget: info.linkTarget });
    }
  }
  return { copies, foreign };
}

/**
 * One skill installed with the skills CLI (ADR-0017, ADR-0021), or removed from every harness.
 *
 * Present: the CLI lists it from the declared source, and each declared agent's own folder holds
 * the CLI's copy, which the CLI's list says and a folder confirms: a lock that names the source
 * is not enough. Apply adds it for the agents that lack it, or for all of them when the source
 * differs.
 *
 * Absent: the CLI lists no such skill and no folder of its copy is left. Its removal clears every
 * agent's folder of that name, so the probe looks at every harness's skills folder: a folder
 * that is neither the CLI's copy nor one handspike installed is a shape it does not know, and apply
 * saves every one of them before the CLI removes the skill.
 */
export const skillsCliSkill: Formula<CliSkillInputs, CliSkillFound> = {
  name: 'skills.cli-skill',
  version: 1,
  privilege: 'user',
  inputs: cliSkillInputs,
  subject: (inputs) => inputs.skill,
  describe: (inputs) =>
    inputs.state === 'present'
      ? `skills add ${inputs.source} --skill ${inputs.skill} -g ${inputs.agents.map((a) => `-a ${a}`).join(' ')}`
      : `skills remove ${inputs.skill} -g`,
  async probe(ctx, inputs): Promise<Probed<CliSkillFound>> {
    const read = await readList(ctx);
    if (!read.ok) {
      return unknown(read);
    }
    const entry = read.data.find((e) => e.name === inputs.skill);
    const listed = entry === undefined ? null : { source: entry.source, agents: entry.agents };
    if (inputs.state === 'absent') {
      const { copies, foreign } = await sortFolders(ctx.executor, inputs.skill, entry);
      return foreign.length > 0
        ? {
            known: false,
            reason: `${foreign.map((f) => f.dir).join(', ')} is not the skills CLI's copy of ${inputs.skill}, which its removal would clear`,
            findings: { skill: inputs.skill, listed, foreign },
          }
        : { known: true, found: { listed, held: [], copies } };
    }
    const unlisted = inputs.agents.filter((a) => cliLabel(a) === undefined);
    if (unlisted.length > 0) {
      return {
        known: false,
        reason: `${unlisted.join(', ')} is not a skills CLI agent handspike knows`,
        findings: { agents: inputs.agents, unlisted },
      };
    }
    const held: string[] = [];
    for (const agent of inputs.agents) {
      if (
        entry?.agents.includes(cliLabel(agent)!) === true &&
        (await agentHoldsFolder(ctx.executor, agent, inputs.skill))
      ) {
        held.push(agent);
      }
    }
    return { known: true, found: { listed, held, copies: [] } };
  },
  check: (inputs, found) =>
    inputs.state === 'absent'
      ? found.listed === null && found.copies.length === 0
      : sameSource(inputs.source, found) && inputs.agents.every((a) => found.held.includes(a)),
  async apply(ctx, inputs, found) {
    if (inputs.state === 'absent') {
      // Every folder the removal can clear is saved first, so nothing it deletes is lost.
      for (const dir of everySkillsDir) {
        await ctx.backup(childPath(dir, inputs.skill));
      }
      return finished(await runSkills(ctx, ['remove', inputs.skill, '-g', '-y']), 'remove');
    }
    const agents = sameSource(inputs.source, found)
      ? inputs.agents.filter((a) => !found.held.includes(a))
      : inputs.agents;
    return finished(
      await runSkills(ctx, [
        'add',
        inputs.source,
        '--skill',
        inputs.skill,
        '-g',
        ...agents.flatMap((a) => ['-a', a]),
        '-y',
      ]),
      'add',
    );
  },
};

/** True when the CLI lists the skill, and from the declared source. */
const sameSource = (source: string, found: CliSkillFound): boolean =>
  found.listed?.source != null && sourceKey(found.listed.source) === sourceKey(source);

/** How a run of the CLI went, as an apply result. */
const finished = (result: RunResult, verb: string) =>
  result.code === 0
    ? { ok: true as const, detail: `skills ${verb}` }
    : { ok: false as const, detail: `skills ${verb}: ${errorLines(result)}` };

const latestInputs = z.object({
  /** The declared CLI skills, sorted, whose updates are applied. */
  skills: z.array(skillName).min(1),
});

export type LatestInputs = z.infer<typeof latestInputs>;

/** The skills `skills check -g` says have an update. */
export type LatestFound = { outdated: string[] };

/** The escape sequences the CLI colours its output with. */
const colours = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * The skills `skills check -g` says have an update, or why its output cannot be read per skill.
 * The CLI prints `↑ <name> has an update` for each and exits 1; it exits 0 when all are up to date
 * or none is tracked. Anything else, such as a count that does not match the lines or a source it
 * could not check, is not read.
 */
function readCheck(result: RunResult): Read<string[]> {
  const lines = result.stdout
    .replace(colours, '')
    .split('\n')
    .map((l) => l.trim());
  const outdated = lines.flatMap((l) => /^↑ (\S+) has an update$/.exec(l)?.[1] ?? []);
  const counted = lines.flatMap((l) => /^(\d+) skill\(s\) can be updated/.exec(l)?.[1] ?? []);
  const findings = {
    command: 'skills check -g',
    code: result.code,
    stdout: result.stdout.slice(0, 500),
  };
  const unreadable = (why: string): Read<string[]> => ({
    ok: false,
    reason: `skills check -g ${why}`,
    findings,
  });
  if (lines.some((l) => /Failed to (check|update)/.test(l))) {
    return unreadable('could not check every source');
  }
  if (
    result.code === 1 &&
    outdated.length > 0 &&
    counted.map(Number).join(',') === `${outdated.length}`
  ) {
    return { ok: true, data: outdated };
  }
  if (
    result.code === 0 &&
    outdated.length === 0 &&
    counted.length === 0 &&
    lines.some((l) => /All global skills are up to date|No global skills tracked/.test(l))
  ) {
    return { ok: true, data: [] };
  }
  return unreadable('printed output that does not say which skills have an update');
}

/**
 * The declared skills at the latest release of their source (ADR-0020). It holds when `skills
 * check -g` lists none of them as outdated; an update of a skill nothing declares is ignored, and
 * apply updates only the declared skills, so the others stay as they are. Output that cannot be
 * read per skill is a shape it does not know.
 */
export const skillsLatest: Formula<LatestInputs, LatestFound> = {
  name: 'skills.latest',
  version: 1,
  privilege: 'user',
  inputs: latestInputs,
  subject: () => 'global',
  describe: (inputs) => `skills update ${inputs.skills.join(' ')} -g`,
  async probe(ctx): Promise<Probed<LatestFound>> {
    const read = readCheck(await runSkills(ctx, ['check', '-g']));
    return read.ok ? { known: true, found: { outdated: read.data } } : unknown(read);
  },
  check: (inputs, found) => !inputs.skills.some((s) => found.outdated.includes(s)),
  async apply(ctx, inputs) {
    return finished(await runSkills(ctx, ['update', ...inputs.skills, '-g', '-y']), 'update');
  },
};

/** The formulas that carry out skills: the skills CLI's, and handspike's own folders. */
export const skillsFormulas = [skillsCliSkill, skillsLatest, skillsFolder];
