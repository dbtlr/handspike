import { z } from 'zod';

import { hashFiles } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { resolvePath } from '../executor/executor.js';
import type { Executor, RunResult } from '../executor/executor.js';
import { errorLines } from '../executor/output.js';
import { childPath } from '../executor/path.js';
import type { Drift, Formula, FormulaContext, Probed } from '../formula/formula.js';
import { SKILL_MARKER, sharedSkillsDir } from '../harness/adapter.js';
import { readOnlyMise } from './mise.js';
import {
  adapterOfAgent,
  agentSkillDirs,
  clearedByRemoval,
  cliInstallDir,
  cliLabel,
  everySkillsDir,
  knownLabels,
  loneCopyDirs,
  removalAgents,
} from './skilldirs.js';
import { readFolder, skillName, skillsFolder } from './skillfolder.js';

/** `https://github.com/owner/repo(.git)` and `owner/repo` name the same source, as the lock records it. */
export function sourceKey(source: string): string {
  return source
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
}

/**
 * The variables by which the skills CLI (1.9.0) puts a harness's folder somewhere else, with the
 * folder each one names by default, and whether the CLI trims the value first. An empty value, or
 * for a trimmed one a blank one, falls back to the default. `CODEX_HOME` is not one: it changes
 * only how the CLI finds Codex installed, not where a folder is. Handspike probes and backs up the
 * default folders only.
 */
const folderVariables: readonly (readonly [name: string, usual: string, trimmed: boolean])[] = [
  ['CLAUDE_CONFIG_DIR', '~/.claude', true],
  ['GROK_HOME', '~/.grok', true],
  ['XDG_CONFIG_HOME', '~/.config', false],
];

/**
 * The names of those variables the account sets to anything but the default folder. With one set,
 * the CLI adds into and removes from a folder handspike has not looked at, so a CLI skill there is
 * a shape it does not know. Read with `env -0` run the way the CLI is run, through `mise exec`,
 * because mise adds the variables its config files set to the ones the account has.
 */
async function movedFolderVariables(ctx: FormulaContext): Promise<string[]> {
  // One read of the whole environment, each variable ended by a NUL, so a value that holds a line
  // break is read whole and no other variable's value can pass for one of these. It exits 0 whatever
  // is set, and whatever mise warns about on stderr; only a read that fails exits otherwise.
  const read = asTheCli('env', ['-0']);
  const result = await ctx.executor.run(read.program, read.args, {
    cwd: ctx.executor.home,
    env: read.env,
  });
  if (result === undefined) {
    throw new Error('mise is not installed');
  }
  if (result.code !== 0) {
    throw new Error(`could not read the environment the skills CLI runs in: ${errorLines(result)}`);
  }
  const environment = new Map<string, string>();
  for (const entry of result.stdout.split('\0')) {
    const at = entry.indexOf('=');
    if (at > 0) {
      environment.set(entry.slice(0, at), entry.slice(at + 1));
    }
  }
  const moved: string[] = [];
  for (const [name, usual, trimmed] of folderVariables) {
    const printed = environment.get(name);
    if (printed === undefined) {
      continue;
    }
    const given = trimmed ? printed.trim() : printed;
    // Without its trailing slashes, but `/` stays `/`: the root is a folder, not an unset variable.
    const value = given.replace(/\/+$/, '') || (given === '' ? '' : '/');
    if (value !== '' && value !== resolvePath(ctx.executor, usual)) {
      moved.push(name);
    }
  }
  return moved;
}

/**
 * The name of a skill installed with the skills CLI: one the CLI writes its folders under as it is,
 * which it lower-cases, turns each run of other characters into `-`, trims of `.` and `-`, and
 * cuts at 255 characters. Any other name would never match the folders the CLI writes. A `_` is
 * refused too: the CLI reads it as `-` when it picks a skill, so the name would not be exact.
 */
export const cliSkillName = skillName.refine(
  (name) =>
    name.length <= 255 &&
    name ===
      name
        .toLowerCase()
        .replace(/[^a-z0-9.]+/g, '-')
        .replace(/^[.-]+|[.-]+$/g, ''),
  'is not a name the skills CLI takes exactly: use lower case, no _, and no run of - or trailing . or -',
);

/**
 * A name as loosely as the CLI can take it. It picks which skill of a source to add with each run
 * of spaces and `_` read as `-`, and names the folder it writes after the source's skill, keeping
 * `_` and turning a space into `-`. So a folder it writes for a declared name differs from that
 * name only in its runs of `-`, `_`, and spaces, and here every such run is one `-`.
 */
const looseName = (name: string): string => name.toLowerCase().replace(/[\s_-]+/g, '-');

/**
 * The folders in any skills folder whose name is not the skill's but is the same loose name, as
 * home-relative paths. The CLI could take one for the skill and remove it, and handspike would
 * have probed and backed up only the exact name, so the skill is then a shape it does not know.
 */
async function looseNamesakes(ctx: FormulaContext, skill: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of everySkillsDir) {
    // Each folder is listed once for the skills of a run. The run forgets its memos after every
    // apply, so a verify, and a probe after one, list the folder as the apply left it.
    const names = await ctx.memo(
      `skills:names:${ctx.executor.home}:${dir}`,
      async () => (await ctx.executor.list(resolvePath(ctx.executor, dir))) ?? [],
    );
    for (const name of names) {
      if (name !== skill && looseName(name) === looseName(skill)) {
        found.push(`${dir}/${name}`);
      }
    }
  }
  return found;
}

const cliSkillInputs = z.discriminatedUnion('state', [
  z.strictObject({
    state: z.literal('present'),
    skill: cliSkillName,
    /** As the layers declare it: `owner/repo` or a URL. Never a flag, which the CLI would read as one. */
    source: z
      .string()
      .min(1)
      .refine(
        (source) => !source.startsWith('-'),
        'begins with -, which the skills CLI reads as a flag',
      ),
    /** The skills CLI's `--agent` names the skill is installed for. */
    agents: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({ state: z.literal('absent'), skill: cliSkillName }),
]);

export type CliSkillInputs = z.infer<typeof cliSkillInputs>;

/** What the skills CLI lists for the skill, and which folders hold or must be cleared. */
export type CliSkillFound = {
  listed: { source: string | null; agents: string[] } | null;
  /** Present: the declared agents whose folder holds the CLI's copy. */
  held: string[];
  /** Absent: the folders of the CLI's copies its removal clears, home-relative. */
  copies: string[];
};

/**
 * How handspike runs `skills <args>`: through mise, naming the tool, so it runs once no layer
 * declares a CLI skill and mise no longer lists it (ADR-0017), and with the usage telemetry the CLI
 * sends unless told not to turned off. The capture runs it the same way.
 */
export const skillsCommand = (args: readonly string[]) => asTheCli('skills', args);

/** A program run the way the skills CLI is run, so it sees the environment the CLI will see. */
const asTheCli = (program: string, args: readonly string[]) => ({
  program: 'mise',
  args: ['exec', 'npm:skills', '--', program, ...args],
  env: { DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' },
});

/** Runs `skills <args>` as `skillsCommand` gives it. A mise that cannot start fails the operation. */
async function runSkills(ctx: FormulaContext, args: string[]): Promise<RunResult> {
  const { program, args: argv, env } = skillsCommand(args);
  const result = await ctx.executor.run(program, argv, { cwd: ctx.executor.home, env });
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

/** A folder of the skill's name that the formula found and that is not the skills CLI's copy. */
type Foreign = { dir: string; type: string; linkTarget: string | null };

/**
 * Tells what is at each folder of a skill's name: nothing, the skills CLI's copy, a folder handspike
 * installed from agents/skills, which carries its marker, or something else. The CLI's list names
 * an agent for any folder of that name with a `SKILL.md`, so it does not tell the CLI's copy from a
 * person's own folder, and the lock decides: `tracked` is true when it tracks the skill. Then the
 * CLI's copy is the shared folder, a link that leads to it, or a real folder that holds the shared
 * folder's files, as when the CLI copied instead of linking. With nothing at the shared path, a
 * real folder in an agent's global folder (`loneCopyDirs`) is the CLI's copy when `lone` is true,
 * as the CLI writes one there with no shared copy when it installs for that agent's folder alone.
 */
async function folderKinds(
  executor: Executor,
  skill: string,
  trust: { tracked: boolean; lone: boolean },
): Promise<
  (home: string) => Promise<{ kind: 'none' } | ({ kind: 'copy' | 'handspike' | 'other' } & Foreign)>
> {
  const shared = resolvePath(executor, childPath(sharedSkillsDir, skill));
  const sharedAbsent = (await executor.stat(shared)) === null;
  const sharedIsCopy =
    trust.tracked && (await executor.stat(shared, { follow: true }))?.type === 'directory';
  const sharedReal = sharedIsCopy ? await executor.physicalPath(shared, { follow: true }) : null;
  const lone = new Set(
    trust.lone && sharedAbsent
      ? loneCopyDirs.map((dir) => resolvePath(executor, childPath(dir, skill)))
      : [],
  );
  let sharedHash: string | undefined;
  const isSharedFiles = async (path: string): Promise<boolean> => {
    if (sharedReal === null) {
      return false;
    }
    sharedHash ??= hashFiles(await readFolder(executor, sharedReal));
    return hashFiles(await readFolder(executor, path)) === sharedHash;
  };
  return async (home) => {
    const path = resolvePath(executor, home);
    const info = await executor.stat(path);
    if (info === null) {
      return { kind: 'none' };
    }
    const is = (kind: 'copy' | 'handspike' | 'other') => ({
      kind,
      dir: home,
      type: info.type,
      linkTarget: info.linkTarget,
    });
    if (path === shared) {
      return is(sharedIsCopy ? 'copy' : 'other');
    }
    if (info.type === 'symlink') {
      return is(
        sharedReal !== null && (await executor.physicalPath(path, { follow: true })) === sharedReal
          ? 'copy'
          : 'other',
      );
    }
    if (info.type !== 'directory') {
      return is('other');
    }
    if ((await executor.stat(childPath(path, SKILL_MARKER)))?.type === 'file') {
      return is('handspike');
    }
    return is(lone.has(path) || (await isSharedFiles(path)) ? 'copy' : 'other');
  };
}

/**
 * One skill installed with the skills CLI (ADR-0017, ADR-0035), or removed from every harness.
 *
 * Present: the CLI lists it from the declared source, and each declared agent's folders hold the
 * CLI's copy, which the CLI's list says and a folder confirms: a lock that names the source is not
 * enough. A copy alone in an agent's folder counts while the lock tracks the skill, from any
 * source: from another one it does not hold, and is replaced like a shared copy, after its backup.
 * Anything else of that name in a folder the harness reads, or at the shared path,
 * is a shape it does not know. Apply backs up every folder the add can replace, the shared one and
 * each declared agent's, since the CLI removes a folder before writing it, then adds the skill for
 * the agents that lack it, or for all of them when the source differs.
 *
 * Absent: the CLI lists no such skill, not even as a lock entry, and no copy of it is left in the
 * folders its removal clears (`clearedByRemoval`). The removal names every adapter's agent, so it
 * clears only those folders, and keeps the shared copy and the lock entry while an agent it finds
 * installed and was not named still has the skill; then the skill is still listed, and verify
 * fails. A folder there that is neither the CLI's copy nor one handspike installed, or an agent the
 * CLI lists the skill for that handspike does not know, is a shape it does not know.
 */
export const skillsCliSkill: Formula<CliSkillInputs, CliSkillFound> = {
  name: 'skills.cli-skill',
  version: 3,
  privilege: 'user',
  inputs: cliSkillInputs,
  subject: (inputs) => inputs.skill,
  describe: (inputs) =>
    inputs.state === 'present'
      ? `skills add ${inputs.source} --skill ${inputs.skill} -g ${inputs.agents.map((a) => `-a ${a}`).join(' ')}`
      : `skills remove ${inputs.skill} -g ${removalAgents.map((a) => `-a ${a}`).join(' ')}`,
  async probe(ctx, inputs): Promise<Probed<CliSkillFound>> {
    const moved = await ctx.memo(`skills:moved:${ctx.executor.home}`, () =>
      movedFolderVariables(ctx),
    );
    if (moved.length > 0) {
      return {
        known: false,
        reason: `${moved.join(', ')} moves a folder the skills CLI installs into, and handspike knows only the usual folders`,
        findings: { skill: inputs.skill, variables: moved },
      };
    }
    const read = await readList(ctx);
    if (!read.ok) {
      return unknown(read);
    }
    const entry = read.data.find((e) => e.name === inputs.skill);
    const listed = entry === undefined ? null : { source: entry.source, agents: entry.agents };
    const tracked = listed?.source != null;
    const namesakes = await looseNamesakes(ctx, inputs.skill);
    if (namesakes.length > 0) {
      return {
        known: false,
        reason: `${namesakes.join(', ')} is a name the skills CLI would take for ${inputs.skill}, and could remove in its place`,
        findings: { skill: inputs.skill, listed, namesakes },
      };
    }
    const kindOf = await folderKinds(ctx.executor, inputs.skill, {
      tracked,
      lone: tracked,
    });
    if (inputs.state === 'absent') {
      const strangers = (entry?.agents ?? []).filter((label) => !knownLabels.has(label));
      if (strangers.length > 0) {
        return {
          known: false,
          reason: `the skills CLI lists ${inputs.skill} for ${strangers.join(', ')}, which handspike does not know, so its removal would leave or clear what handspike cannot see`,
          findings: { skill: inputs.skill, listed, strangers },
        };
      }
      const copies: string[] = [];
      const foreign: Foreign[] = [];
      for (const dir of clearedByRemoval) {
        const found = await kindOf(childPath(dir, inputs.skill));
        if (found.kind === 'copy') {
          copies.push(found.dir);
        } else if (found.kind === 'other') {
          foreign.push({ dir: found.dir, type: found.type, linkTarget: found.linkTarget });
        }
      }
      if (foreign.length > 0) {
        return {
          known: false,
          reason: `${foreign.map((f) => f.dir).join(', ')} is not the skills CLI's copy of ${inputs.skill}, which its removal would clear`,
          findings: { skill: inputs.skill, listed, foreign },
        };
      }
      // Listed, but by no lock entry and no folder of this name: the CLI names a skill by its
      // SKILL.md, so the entry is some other folder's, and a removal by this name would fall back
      // to whatever the CLI can match it to.
      if (entry !== undefined && !tracked && copies.length === 0) {
        return {
          known: false,
          reason: `the skills CLI lists ${inputs.skill}, but its lock does not track it and no folder has that name, so its removal would act on something else`,
          findings: { skill: inputs.skill, listed },
        };
      }
      return { known: true, found: { listed, held: [], copies } };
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
    const foreign = new Map<string, Foreign>();
    // The shared folder is looked at whichever agents are declared: an add for agents with
    // different folders writes it, and the CLI lists any folder there as the skill.
    const shared = await kindOf(childPath(sharedSkillsDir, inputs.skill));
    if (shared.kind === 'other' || shared.kind === 'handspike') {
      foreign.set(shared.dir, {
        dir: shared.dir,
        type: shared.type,
        linkTarget: shared.linkTarget,
      });
    }
    for (const agent of inputs.agents) {
      let copy = false;
      for (const dir of agentSkillDirs(adapterOfAgent(agent)!)) {
        const found = await kindOf(childPath(dir, inputs.skill));
        if (found.kind === 'copy') {
          copy = true;
        } else if (found.kind !== 'none') {
          foreign.set(found.dir, {
            dir: found.dir,
            type: found.type,
            linkTarget: found.linkTarget,
          });
        }
      }
      if (copy && entry?.agents.includes(cliLabel(agent)!) === true) {
        held.push(agent);
      }
    }
    if (foreign.size > 0) {
      return {
        known: false,
        reason: `${[...foreign.keys()].join(', ')} is not the skills CLI's copy of ${inputs.skill}, and the harness reads it`,
        findings: { skill: inputs.skill, listed, foreign: [...foreign.values()] },
      };
    }
    return { known: true, found: { listed, held, copies: [] } };
  },
  check: (inputs, found, home) =>
    inputs.state === 'absent'
      ? found.listed === null && found.copies.length === 0
      : sameSource(inputs.source, found.listed, home) &&
        inputs.agents.every((a) => found.held.includes(a)),
  // A removal retires the skill. A re-check runs the CLI through mise only when it is installed,
  // offline and never installing, so it fetches and installs nothing to run.
  drift: {
    recorded: cliSkillInputs,
    record: (inputs) => (inputs.state === 'absent' ? null : inputs),
    async probe(ctx, recorded) {
      const readOnly = readOnlyMise(ctx);
      await ctx.memo(`skills:installed:${ctx.executor.home}`, () => cliInstalled(readOnly));
      return skillsCliSkill.probe(readOnly, recorded);
    },
    holds: (recorded, found, home) => skillsCliSkill.check(recorded, found, home),
  } satisfies Drift<CliSkillInputs, CliSkillFound, CliSkillInputs>,
  async apply(ctx, inputs, found) {
    if (inputs.state === 'absent') {
      // The removal names its agents, so it clears only the folders in `clearedByRemoval`, and
      // each of them is saved first: nothing it deletes is lost.
      for (const dir of clearedByRemoval) {
        await ctx.backup(childPath(dir, inputs.skill));
      }
      return finished(
        await runSkills(ctx, [
          'remove',
          inputs.skill,
          '-g',
          ...removalAgents.flatMap((a) => ['-a', a]),
          '-y',
        ]),
        'remove',
      );
    }
    const agents = sameSource(inputs.source, found.listed, ctx.executor.home)
      ? inputs.agents.filter((a) => !found.held.includes(a))
      : inputs.agents;
    // The CLI removes each folder it writes first, the shared one and each agent's, and the
    // agents it names decide which: every one an add for the declared agents can write is saved.
    for (const dir of new Set([sharedSkillsDir, ...inputs.agents.map((a) => cliInstallDir(a)!)])) {
      await ctx.backup(childPath(dir, inputs.skill));
    }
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

/**
 * Resolves when mise has a version of the skills CLI installed, and throws otherwise, so a re-check
 * never runs the CLI that `mise exec` would have to install first.
 */
async function cliInstalled(ctx: FormulaContext): Promise<void> {
  const command = 'mise ls --installed --json npm:skills';
  const result = await ctx.executor.run('mise', ['ls', '--installed', '--json', 'npm:skills'], {
    cwd: ctx.executor.home,
  });
  if (result === undefined) {
    throw new Error('mise is not installed');
  }
  if (result.code !== 0) {
    throw new Error(`${command} failed: ${errorLines(result)}`);
  }
  let installed: unknown;
  try {
    installed = JSON.parse(result.stdout || '[]');
  } catch {
    throw new Error(`${command} did not print JSON`);
  }
  if (!Array.isArray(installed)) {
    throw new Error(`${command} did not print a list`);
  }
  if (installed.length === 0) {
    throw new Error('the skills CLI is not installed, and re-checking installs nothing');
  }
}

/** True when the CLI lists the skill, and from the declared source, both in the `~/` form (ADR-0039). */
const sameSource = (source: string, listed: CliSkillFound['listed'], home: string): boolean =>
  listed?.source != null &&
  sourceKey(homeRelative(listed.source, home)) === sourceKey(homeRelative(source, home));

/** How a run of the CLI went, as an apply result. */
const finished = (result: RunResult, verb: string) =>
  result.code === 0
    ? { ok: true as const, detail: `skills ${verb}` }
    : { ok: false as const, detail: `skills ${verb}: ${errorLines(result)}` };

const latestInputs = z.strictObject({
  /** The declared CLI skills, sorted, whose updates are applied. */
  skills: z.array(cliSkillName).min(1),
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
export function readCheck(result: RunResult): Read<string[]> {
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
 * apply names only the declared skills, so the CLI leaves the others as they are. Which harnesses
 * the CLI updates a skill for is the CLI's to decide. Output that cannot be read per skill is a
 * shape it does not know. Apply first backs up the copies of each outdated declared skill in the
 * folders handspike knows, since the CLI removes a folder before it writes it.
 */
export const skillsLatest: Formula<LatestInputs, LatestFound> = {
  name: 'skills.latest',
  version: 2,
  privilege: 'user',
  inputs: latestInputs,
  subject: () => 'global',
  describe: (inputs) => `skills update ${inputs.skills.join(' ')} -g`,
  async probe(ctx): Promise<Probed<LatestFound>> {
    const read = readCheck(await runSkills(ctx, ['check', '-g']));
    return read.ok ? { known: true, found: { outdated: read.data } } : unknown(read);
  },
  check: (inputs, found) => !inputs.skills.some((s) => found.outdated.includes(s)),
  // It only moves skills that `skills.cli-skill` keeps to their latest release.
  drift: 'none',
  async apply(ctx, inputs, found) {
    for (const skill of inputs.skills.filter((s) => found.outdated.includes(s))) {
      for (const dir of everySkillsDir) {
        await ctx.backup(childPath(dir, skill));
      }
    }
    return finished(await runSkills(ctx, ['update', ...inputs.skills, '-g', '-y']), 'update');
  },
};

/** The formulas that carry out skills: the skills CLI's, and handspike's own folders. */
export const skillsFormulas = [skillsCliSkill, skillsLatest, skillsFolder];
