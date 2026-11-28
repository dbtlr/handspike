import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import { builtInFormulas } from './index.js';
import { cliLabel } from './skilldirs.js';
import { skillsFolder } from './skillfolder.js';
import { skillsCliSkill, skillsLatest, sourceKey } from './skills.js';

const home = () => realpathSync(mkdtempSync(join(tmpdir(), 'handspike-skills-')));

/** Where the skills CLI links each non-universal agent to its one copy; the others read `~/.agents/skills`. */
const linked: Record<string, string> = {
  'claude-code': '.claude/skills',
  grok: '.grok/skills',
  antigravity: '.gemini/config/skills',
};

/** True when something, even a link that leads nowhere, is at the path. */
const there = (path: string) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

const ansi = (text: string) => `\u001B[38;5;102m${text}\u001B[0m`;

/**
 * A scripted skills CLI after the real one (vercel-labs/skills 1.9.0): `skills list -g --json`
 * prints an array with each skill's agents by display name; `skills check -g` prints `↑ name has an
 * update` for each outdated skill and exits 1; `add` writes the one copy in `~/.agents/skills` and
 * links the agents that do not read it; `remove` deletes the copy and every link. It acts on real
 * folders under `dir`, and records the environment each run got.
 */
function cli(dir: string) {
  const entries = new Map<string, { source: string | null; agents: Set<string> }>();
  const outdated = new Set<string>();
  const envs: (Record<string, string> | undefined)[] = [];
  const updates: string[][] = [];
  const ok = (stdout = '', code = 0): RunResult => ({ code, stdout, stderr: '' });
  const canonical = (name: string) => join(dir, '.agents/skills', name);

  function install(name: string, source: string | null, agents: string[]) {
    mkdirSync(canonical(name), { recursive: true });
    writeFileSync(join(canonical(name), 'SKILL.md'), `skill ${name}\n`);
    const entry = entries.get(name) ?? { source, agents: new Set<string>() };
    entry.source = source;
    for (const agent of agents) {
      entry.agents.add(cliLabel(agent)!);
      const where = linked[agent];
      if (where !== undefined) {
        mkdirSync(join(dir, where), { recursive: true });
        rmSync(join(dir, where, name), { recursive: true, force: true });
        symlinkSync(canonical(name), join(dir, where, name));
      }
    }
    entries.set(name, entry);
  }

  /** What `output` makes the next `skills check -g` print, with its exit code. */
  let checkOutput: ((names: string[]) => RunResult) | undefined;

  const program = (args: readonly string[], options?: RunOptions): RunResult | undefined => {
    const [exec, tool, dashes, skills, command, ...rest] = args;
    if (exec !== 'exec' || tool !== 'npm:skills' || dashes !== '--' || skills !== 'skills') {
      return { code: 1, stdout: '', stderr: `mise: unexpected ${args.join(' ')}` };
    }
    envs.push(options?.env);
    if (command === 'list') {
      return ok(
        JSON.stringify(
          [...entries].map(([name, e]) => ({
            name,
            path: canonical(name),
            scope: 'global',
            agents: [...e.agents],
            source: e.source,
            sourceUrl: null,
            sourceType: e.source === null ? null : 'github',
            renamedFrom: null,
            status: e.source === null ? 'untracked' : 'tracked',
          })),
        ),
      );
    }
    if (command === 'check') {
      const names = [...outdated];
      if (checkOutput !== undefined) {
        return checkOutput(names);
      }
      return names.length === 0
        ? ok(`Checking for skill updates…\n\n${ansi('✓ All global skills are up to date')}\n\n`)
        : ok(
            `Checking for skill updates…\n\n${names.map((n) => ansi(`↑ ${n} has an update`)).join('\n')}\n\n${ansi(`${names.length} skill(s) can be updated; run npx skills update to install`)}\n\n`,
            1,
          );
    }
    if (command === 'update') {
      const names = rest.filter((a) => !a.startsWith('-'));
      updates.push(names);
      for (const name of names) {
        outdated.delete(name);
      }
      return ok();
    }
    if (command === 'add') {
      const [source, ...flags] = rest;
      const skill = flags[flags.indexOf('--skill') + 1]!;
      const agents = flags.flatMap((f, i) => (flags[i - 1] === '-a' ? [f] : []));
      install(skill, source ?? null, agents);
      return ok();
    }
    if (command === 'remove') {
      const name = rest[0]!;
      rmSync(canonical(name), { recursive: true, force: true });
      for (const where of Object.values(linked)) {
        rmSync(join(dir, where, name), { recursive: true, force: true });
      }
      entries.delete(name);
      return ok();
    }
    return { code: 1, stdout: '', stderr: `skills: unknown command ${command}` };
  };

  return {
    program,
    install,
    outdated,
    envs,
    updates,
    entries,
    printOnCheck(output: (names: string[]) => RunResult) {
      checkOutput = output;
    },
  };
}

type Cli = ReturnType<typeof cli>;

function run(dir: string, skills: Cli | null, ops: Operation[]) {
  const executor = scriptedExecutor(dir, skills === null ? {} : { mise: skills.program });
  return {
    executor,
    results: runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      ops,
    ),
  };
}

const add = (skill: string, agents: string[], source = 'owner/repo') =>
  operation(skillsCliSkill, { state: 'present', skill, source, agents });
const drop = (skill: string) => operation(skillsCliSkill, { state: 'absent', skill });
const latest = (...skills: string[]) => operation(skillsLatest, { skills });

/** The calls of the skills CLI itself, as `skills <args>`. */
const skillCalls = (calls: string[][]) =>
  calls.filter(([, tool]) => tool === 'exec').map((c) => c.slice(5).join(' '));

test('skills.cli-skill is a user formula named for the skill', () => {
  const op = add('foo', ['claude-code']);
  expect(op.id).toBe('skills.cli-skill:foo');
  expect(drop('foo').id).toBe('skills.cli-skill:foo');
  expect([skillsCliSkill.privilege, skillsCliSkill.version]).toEqual(['user', 1]);
  expect(skillsCliSkill.describe(op.inputs as never)).toBe(
    'skills add owner/repo --skill foo -g -a claude-code',
  );
  expect(skillsCliSkill.describe(drop('foo').inputs as never)).toBe('skills remove foo -g');
  expect(() => add('../foo', ['codex'])).toThrow();
  expect(() => add('foo', [])).toThrow();
});

test('every harness adapter has a name the skills CLI lists it under', () => {
  for (const adapter of adapters) {
    expect(cliLabel(adapter.skillsAgent), adapter.name).toBeTypeOf('string');
  }
});

test('a source is the same however it is spelled', () => {
  expect(sourceKey('https://github.com/owner/repo.git')).toBe('owner/repo');
  expect(sourceKey('owner/repo')).toBe('owner/repo');
});

test('present: a skill that is not installed is added for its agents, with telemetry off', async () => {
  const dir = home();
  const skills = cli(dir);
  const { executor, results } = run(dir, skills, [add('foo', ['claude-code', 'codex'])]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls)).toContain(
    'add owner/repo --skill foo -g -a claude-code -a codex -y',
  );
  expect(existsSync(join(dir, '.claude/skills/foo/SKILL.md'))).toBe(true);
  expect(existsSync(join(dir, '.agents/skills/foo/SKILL.md'))).toBe(true);
});

test('present: the CLI runs with telemetry off when it changes something', async () => {
  const dir = home();
  const seen: (Record<string, string> | undefined)[] = [];
  const skills = cli(dir);
  const program = skills.program;
  const executor = scriptedExecutor(dir, {
    mise: (args, options) => {
      seen.push(options?.env);
      return program(args, options);
    },
  });
  await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [add('foo', ['codex'])],
  );
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.every((env) => env?.DISABLE_TELEMETRY === '1' && env.DO_NOT_TRACK === '1')).toBe(
    true,
  );
});

test('present: a skill installed from the same source for every agent holds, whatever the source is spelled like', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  const { executor, results } = run(dir, skills, [
    add('foo', ['claude-code', 'codex'], 'https://github.com/owner/repo.git'),
  ]);
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([]);
});

test('present: the lock naming the source is not enough, since an agent whose folder lacks the skill is missing it', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'grok']);
  // The lock and the list still name Claude Code, but its folder is gone.
  rmSync(join(dir, '.claude/skills/foo'));
  const { executor, results } = run(dir, skills, [add('foo', ['claude-code', 'grok'])]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([
    'add owner/repo --skill foo -g -a claude-code -y',
  ]);
  expect(existsSync(join(dir, '.claude/skills/foo/SKILL.md'))).toBe(true);
});

test('present: an agent the CLI does not list the skill for is missing it, though its folder exists', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['codex']);
  // A folder of someone else's in Grok's skills folder is not the CLI's copy.
  mkdirSync(join(dir, '.grok/skills/foo'), { recursive: true });
  const { executor, results } = run(dir, skills, [add('foo', ['codex', 'grok'])]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([
    'add owner/repo --skill foo -g -a grok -y',
  ]);
});

test('present: a skill from another source, or from none, is added again for every agent', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'other/repo', ['claude-code', 'codex']);
  skills.install('bar', null, ['claude-code', 'codex']);
  const { executor, results } = run(dir, skills, [
    add('foo', ['claude-code', 'codex']),
    add('bar', ['claude-code', 'codex']),
  ]);
  expect((await results).map((r) => r.status)).toEqual(['completed', 'completed']);
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([
    'add owner/repo --skill foo -g -a claude-code -a codex -y',
    'add owner/repo --skill bar -g -a claude-code -a codex -y',
  ]);
});

test('present: an agent the formula does not know fails without running the CLI', async () => {
  const dir = home();
  const { executor, results } = run(dir, cli(dir), [add('foo', ['nonesuch'])]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.cli-skill does not know this shape');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([]);
});

test('a list the formula cannot read is an unknown shape', async () => {
  for (const [stdout, code] of [
    ['not json', 0],
    ['{"foo":1}', 0],
    ['[{"name":1}]', 0],
    ['[]', 2],
  ] as const) {
    const dir = home();
    const skills = cli(dir);
    const program = skills.program;
    const executor = scriptedExecutor(dir, {
      mise: (args, options) =>
        args.includes('list') ? { code, stdout, stderr: 'boom' } : program(args, options),
    });
    const [result] = await runOperations(
      {
        executor,
        formulas: builtInFormulas,
        backupDir: join(dir, 'backups'),
        secrets: [],
        starting: async () => {},
      },
      [add('foo', ['codex'])],
    );
    expect(result?.status).toBe('failed');
    expect(result?.detail).toContain('skills.cli-skill does not know this shape');
    expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([]);
  }
});

test('operations for several skills share one list', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['codex']);
  skills.install('bar', 'owner/repo', ['codex']);
  const { executor, results } = run(dir, skills, [add('foo', ['codex']), add('bar', ['codex'])]);
  await results;
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('list'))).toHaveLength(1);
});

test('the CLI missing fails the operation', async () => {
  const dir = home();
  const [result] = await run(dir, null, [add('foo', ['codex'])]).results;
  expect(result).toMatchObject({ status: 'failed', detail: 'mise is not installed' });
});

test('absent: removing a CLI skill backs up and clears every agent folder of that name', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex', 'grok']);
  const { executor, results } = run(dir, skills, [drop('foo')]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls)).toContain('remove foo -g -y');
  for (const where of ['.agents/skills', '.claude/skills', '.grok/skills']) {
    expect(existsSync(join(dir, where, 'foo')), where).toBe(false);
  }
  // Each folder was saved first: the shared copy, and the two links.
  for (const where of ['.agents/skills', '.claude/skills', '.grok/skills']) {
    expect(there(join(dir, 'backups/home', where, 'foo')), where).toBe(true);
  }
});

test('absent: a folder in another harness skills folder that is not the CLI copy is an unknown shape', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code']);
  // The CLI never installed this one: no marker, and the CLI does not list it for Antigravity.
  mkdirSync(join(dir, '.gemini/config/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.gemini/config/skills/foo/SKILL.md'), 'mine');
  const { executor, results } = run(dir, skills, [drop('foo')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.cli-skill does not know this shape');
  expect(result?.detail).toContain('.gemini/config/skills/foo');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('remove'))).toEqual([]);
  expect(existsSync(join(dir, '.claude/skills/foo'))).toBe(true);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('absent: a link from an agent folder to somewhere else is an unknown shape', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['codex']);
  mkdirSync(join(dir, 'workspace/foo'), { recursive: true });
  mkdirSync(join(dir, '.claude/skills'), { recursive: true });
  symlinkSync(join(dir, 'workspace/foo'), join(dir, '.claude/skills/foo'));
  const [result] = await run(dir, skills, [drop('foo')]).results;
  expect(result?.status).toBe('failed');
  expect(existsSync(join(dir, 'workspace/foo'))).toBe(true);
});

test('absent: a folder handspike installed from agents/skills is saved, and does not block the removal', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code']);
  mkdirSync(join(dir, '.codex/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.codex/skills/foo', SKILL_MARKER), 'marker');
  const [result] = await run(dir, skills, [drop('foo')]).results;
  expect(result?.status).toBe('completed');
  expect(existsSync(join(dir, 'backups/home/.codex/skills/foo', SKILL_MARKER))).toBe(true);
});

test('absent: a skill the CLI does not list, with no folder of its own, already holds', async () => {
  const dir = home();
  const skills = cli(dir);
  const { executor, results } = run(dir, skills, [drop('foo')]);
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('remove'))).toEqual([]);
});

test('skills.latest is a user formula with the subject global', () => {
  expect(latest('foo', 'bar').id).toBe('skills.latest:global');
  expect([skillsLatest.privilege, skillsLatest.version]).toEqual(['user', 1]);
  expect(skillsLatest.describe(latest('bar', 'foo').inputs as never)).toBe(
    'skills update bar foo -g',
  );
  expect(() => operation(skillsLatest, { skills: [] })).toThrow();
});

test('latest: an update of a declared skill is applied to the declared skills', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('bar', 'owner/repo', ['codex']);
  skills.install('foo', 'owner/repo', ['codex']);
  skills.outdated.add('foo');
  const { executor, results } = run(dir, skills, [latest('bar', 'foo')]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('update'))).toEqual([
    'update bar foo -g -y',
  ]);
  expect(skills.outdated.size).toBe(0);
});

test('latest: skills up to date hold, with nothing updated', async () => {
  const dir = home();
  const { executor, results } = run(dir, cli(dir), [latest('foo')]);
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('update'))).toEqual([]);
});

test('latest: an update of a skill nothing declares is ignored, and the skill is left as it is', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.outdated.add('stranger');
  const only = run(dir, skills, [latest('foo')]);
  expect((await only.results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(skillCalls(only.executor.calls).filter((c) => c.startsWith('update'))).toEqual([]);

  // With a declared skill outdated too, only it is updated and verified; the stranger stays outdated.
  skills.outdated.add('foo');
  const both = run(dir, skills, [latest('foo')]);
  expect((await both.results)[0]?.status).toBe('completed');
  expect(skillCalls(both.executor.calls).filter((c) => c.startsWith('update'))).toEqual([
    'update foo -g -y',
  ]);
  expect([...skills.outdated]).toEqual(['stranger']);
});

test('latest: a lock that tracks nothing holds', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.printOnCheck(() => ({
    code: 0,
    stdout:
      'No global skills tracked in lock file.\nInstall skills with npx skills add <package> -g\n',
    stderr: '',
  }));
  expect((await run(dir, skills, [latest('foo')]).results)[0]?.detail).toBe('already holds');
});

test('latest: output that cannot be read per skill is an unknown shape, and nothing is updated', async () => {
  const outputs: [string, number][] = [
    ['', 0],
    ['something else entirely\n', 0],
    ['2 skill(s) can be updated; run npx skills update to install\n', 1],
    ['↑ foo has an update\n', 0],
    ['↑ foo has an update\n2 skill(s) can be updated; run npx skills update to install\n', 1],
    ['✗ Failed to check skills from owner/repo\n✓ All global skills are up to date\n', 1],
    ['↑ foo has an update\n', 2],
  ];
  for (const [stdout, code] of outputs) {
    const dir = home();
    const skills = cli(dir);
    skills.printOnCheck(() => ({ code, stdout, stderr: '' }));
    const { executor, results } = run(dir, skills, [latest('foo')]);
    const [result] = await results;
    expect(result?.status, stdout).toBe('failed');
    expect(result?.detail, stdout).toContain('skills.latest does not know this shape');
    expect(skillCalls(executor.calls).filter((c) => c.startsWith('update'))).toEqual([]);
  }
});

test('latest: a check that cannot start fails the operation', async () => {
  const dir = home();
  const [result] = await run(dir, null, [latest('foo')]).results;
  expect(result).toMatchObject({ status: 'failed', detail: 'mise is not installed' });
});

test('a repo skill replaces a CLI copy: the removal runs first, then each harness folder is installed', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  const folder = (root: string) =>
    operation(
      skillsFolder,
      {
        state: 'present',
        dir: `${root}/foo`,
        name: 'foo',
        files: { 'SKILL.md': Buffer.from('mine').toString('base64') },
      },
      ['skills.cli-skill:foo'],
    );
  const results = await run(dir, skills, [
    folder('~/.claude/skills'),
    folder('~/.codex/skills'),
    drop('foo'),
  ]).results;
  expect(results.map((r) => r.status)).toEqual(['completed', 'completed', 'completed']);
  expect(skills.entries.has('foo')).toBe(false);
  for (const where of ['.claude/skills', '.codex/skills']) {
    expect(readFileSync(join(dir, where, 'foo/SKILL.md'), 'utf8')).toBe('mine');
    expect(existsSync(join(dir, where, 'foo', SKILL_MARKER))).toBe(true);
  }
  expect(existsSync(join(dir, '.agents/skills/foo'))).toBe(false);
});
