import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import type { RunOptions, RunResult } from '../executor/executor.js';
import { scriptedExecutor } from '../executor/scripted.js';
import { recheckOf, recordOf } from '../formula/drift-testing.js';
import { keep } from '../formula/drift.js';
import { operation } from '../formula/formula.js';
import type { Formula, Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import { builtInFormulas } from './index.js';
import { clearedByRemoval, cliLabel } from './skilldirs.js';
import { skillsFolder } from './skillfolder.js';
import { skillsCliSkill, skillsLatest, sourceKey } from './skills.js';

const home = () => realpathSync(makeScratchDirectory('skills'));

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
 * Part of the skills CLI's agent table (vercel-labs/skills 1.9.0), home-relative: the name `list`
 * gives each agent, its global skills folder, whether it reads the shared copy instead of a link
 * in that folder, whether its project skills folder is the shared `.agents/skills`, which decides
 * whether an add copies or links, and the folder whose presence makes the CLI find it installed.
 * Cursor and Gemini CLI are agents no adapter holds; the CLI finds Gemini CLI wherever `~/.gemini`
 * is.
 */
const table: Record<
  string,
  { label: string; dir: string; shared: boolean; universal: boolean; detect: string }
> = {
  'claude-code': {
    label: 'Claude Code',
    dir: '.claude/skills',
    shared: false,
    universal: false,
    detect: '.claude',
  },
  codex: { label: 'Codex', dir: '.agents/skills', shared: true, universal: true, detect: '.codex' },
  opencode: {
    label: 'OpenCode',
    dir: '.config/opencode/skills',
    shared: true,
    universal: true,
    detect: '.config/opencode',
  },
  grok: {
    label: 'Grok Build',
    dir: '.grok/skills',
    shared: false,
    universal: false,
    detect: '.grok',
  },
  antigravity: {
    label: 'Antigravity',
    dir: '.gemini/config/skills',
    shared: false,
    universal: true,
    detect: '.gemini/antigravity',
  },
  cursor: {
    label: 'Cursor',
    dir: '.cursor/skills',
    shared: true,
    universal: true,
    detect: '.cursor',
  },
  'gemini-cli': {
    label: 'Gemini CLI',
    dir: '.gemini/skills',
    shared: true,
    universal: true,
    detect: '.gemini',
  },
};

/**
 * A scripted skills CLI after the real one (1.9.0), acting on real folders under `dir`, where the
 * agents in `installed` are found installed. `list -g --json` names an agent for a skill when the
 * CLI finds it installed and its folder for the skill exists beside the shared copy, or when its
 * own global folder holds a folder of that name with a `SKILL.md`, whatever else is in it.
 * `check -g` prints `↑ name has an update` for each outdated skill and exits 1. `add` copies when
 * the agents it names share one project skills folder, as any one agent does: it writes a real
 * folder where each agent reads, the shared folder for one that reads it and the agent's global
 * folder otherwise, with no shared copy for an agent that does not read it. Otherwise it writes the
 * shared copy and links the agents that do not read it. It removes whatever is at a folder before
 * writing it, and leaves a link that already leads to the shared copy. `remove <name> -g`
 * deletes the skill's entry in the global folder of every agent `-a` names, or of every agent in
 * its table without `-a`, then the shared copy and the lock entry, unless an agent it finds
 * installed and was not named still has the skill. It records each path it deleted.
 */
function cli(dir: string, installed = ['claude-code', 'codex', 'opencode', 'grok']) {
  for (const agent of installed) {
    mkdirSync(join(dir, table[agent]!.detect), { recursive: true });
  }
  const lock = new Map<string, string | null>();
  const outdated = new Set<string>();
  const envs: (Record<string, string> | undefined)[] = [];
  const updates: string[][] = [];
  const removed: string[] = [];
  const ok = (stdout = '', code = 0): RunResult => ({ code, stdout, stderr: '' });
  const canonical = (name: string) => join(dir, '.agents/skills', name);
  const detected = (agent: string) => existsSync(join(dir, table[agent]!.detect));
  const installDir = (agent: string) =>
    join(dir, table[agent]!.shared ? '.agents/skills' : table[agent]!.dir);
  const hasSkill = (path: string) => existsSync(join(path, 'SKILL.md'));
  const names = (path: string) => (existsSync(path) ? readdirSync(path) : []);

  function install(name: string, source: string | null, agents: string[]) {
    const write = (path: string) => {
      rmSync(path, { recursive: true, force: true });
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'SKILL.md'), `skill ${name}\n`);
    };
    lock.set(name, source);
    const projectDirs = new Set(
      agents.map((a) => (table[a]!.universal ? '.agents/skills' : table[a]!.dir)),
    );
    if (projectDirs.size <= 1) {
      for (const agent of new Set(agents.map((a) => join(installDir(a), name)))) {
        write(agent);
      }
      return;
    }
    write(canonical(name));
    for (const agent of agents.filter((a) => !table[a]!.shared)) {
      const where = join(dir, table[agent]!.dir, name);
      if (there(where) && existsSync(where) && realpathSync(where) === canonical(name)) {
        continue;
      }
      rmSync(where, { recursive: true, force: true });
      mkdirSync(dirname(where), { recursive: true });
      symlinkSync(relative(dirname(where), canonical(name)), where);
    }
  }

  function listed(name: string): string[] {
    return Object.keys(table)
      .filter((agent) => {
        const own = join(dir, table[agent]!.dir);
        const scanned = (detected(agent) || existsSync(own)) && own !== join(dir, '.agents/skills');
        return (
          (hasSkill(canonical(name)) &&
            detected(agent) &&
            existsSync(join(installDir(agent), name))) ||
          (scanned && hasSkill(join(own, name)))
        );
      })
      .map((agent) => table[agent]!.label);
  }

  /** What `output` makes the next `skills check -g` print, with its exit code. */
  let checkOutput: ((names: string[]) => RunResult) | undefined;

  const program = (args: readonly string[], options?: RunOptions): RunResult | undefined => {
    const [exec, tool, dashes, skills, command, ...rest] = args;
    // The environment the CLI would run in is read the way the CLI is run: through mise.
    if (exec === 'exec' && tool === 'npm:skills' && dashes === '--' && skills === 'env') {
      if (command !== '-0') {
        return { code: 1, stdout: '', stderr: `env: unexpected ${args.join(' ')}` };
      }
      const printed = Object.entries(api.env).map(([name, value]) => `${name}=${value}\0`);
      return { code: 0, stdout: `PATH=/usr/bin\0${printed.join('')}`, stderr: api.envWarning };
    }
    if (exec !== 'exec' || tool !== 'npm:skills' || dashes !== '--' || skills !== 'skills') {
      return { code: 1, stdout: '', stderr: `mise: unexpected ${args.join(' ')}` };
    }
    envs.push(options?.env);
    if (command === 'list') {
      const found = new Set([
        ...names(join(dir, '.agents/skills')).filter((n) => hasSkill(canonical(n))),
        ...Object.values(table).flatMap((a) =>
          names(join(dir, a.dir)).filter((n) => hasSkill(join(dir, a.dir, n))),
        ),
      ]);
      const skillsFound = [...found].map((name) => ({
        name,
        agents: listed(name),
        source: lock.get(name) ?? null,
      }));
      const missing = [...lock]
        .filter(([name]) => !found.has(name))
        .map(([name, source]) => ({ name, agents: [], source }));
      return ok(
        JSON.stringify(
          [...skillsFound, ...missing].map((s) => ({
            ...s,
            path: null,
            scope: 'global',
            sourceUrl: null,
            sourceType: s.source === null ? null : 'github',
            renamedFrom: null,
            status: s.source === null ? 'untracked' : 'tracked',
          })),
        ),
      );
    }
    if (command === 'check') {
      const outdatedNames = [...outdated];
      if (checkOutput !== undefined) {
        return checkOutput(outdatedNames);
      }
      return outdatedNames.length === 0
        ? ok(`Checking for skill updates…\n\n${ansi('✓ All global skills are up to date')}\n\n`)
        : ok(
            `Checking for skill updates…\n\n${outdatedNames.map((n) => ansi(`↑ ${n} has an update`)).join('\n')}\n\n${ansi(`${outdatedNames.length} skill(s) can be updated; run npx skills update to install`)}\n\n`,
            1,
          );
    }
    if (command === 'update') {
      const updated = rest.filter((a) => !a.startsWith('-'));
      updates.push(updated);
      for (const name of updated) {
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
      const named = rest.flatMap((f, i) => (rest[i - 1] === '-a' ? [f] : []));
      const targets = named.length > 0 ? named : Object.keys(table);
      const clear = (path: string) => {
        if (there(path)) {
          removed.push(path);
          rmSync(path, { recursive: true, force: true });
        }
      };
      for (const agent of targets) {
        for (const path of new Set([
          join(installDir(agent), name),
          join(dir, table[agent]!.dir, name),
        ])) {
          if (path !== canonical(name)) {
            clear(path);
          }
        }
      }
      const stillUsed = Object.keys(table)
        .filter((a) => detected(a) && !targets.includes(a))
        .some((a) => there(join(installDir(a), name)));
      if (!stillUsed) {
        clear(canonical(name));
        lock.delete(name);
      }
      return ok();
    }
    return { code: 1, stdout: '', stderr: `skills: unknown command ${command}` };
  };

  const api = {
    program,
    /** The variables `mise exec` gives the CLI, which a test sets to move a folder. */
    env: {} as Record<string, string>,
    /** What mise writes to stderr as it reads that environment, such as a warning about its config. */
    envWarning: '',
    install,
    outdated,
    envs,
    updates,
    lock,
    removed,
    printOnCheck(output: (names: string[]) => RunResult) {
      checkOutput = output;
    },
  };
  return api;
}

type Cli = ReturnType<typeof cli>;

function run(dir: string, skills: Cli | null, ops: Operation[], env: Record<string, string> = {}) {
  if (skills !== null) {
    skills.env = env;
  }
  // A bare `env` sees no variable: only what mise gives the CLI counts.
  const executor = scriptedExecutor(dir, {
    env: () => ({ code: 0, stdout: '', stderr: '' }),
    ...(skills === null ? {} : { mise: skills.program }),
  });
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
  calls.filter((c) => c[1] === 'exec' && c[4] === 'skills').map((c) => c.slice(5).join(' '));

const removal = 'remove foo -g -a claude-code -a codex -a opencode -a grok -a antigravity -y';

test('skills.cli-skill is a user formula named for the skill', () => {
  const op = add('foo', ['claude-code']);
  expect(op.id).toBe('skills.cli-skill:foo');
  expect(drop('foo').id).toBe('skills.cli-skill:foo');
  expect([skillsCliSkill.privilege, skillsCliSkill.version]).toEqual(['user', 3]);
  expect(skillsCliSkill.describe(op.inputs as never)).toBe(
    'skills add owner/repo --skill foo -g -a claude-code',
  );
  expect(skillsCliSkill.describe(drop('foo').inputs as never)).toBe(
    'skills remove foo -g -a claude-code -a codex -a opencode -a grok -a antigravity',
  );
  expect(() => add('../foo', ['codex'])).toThrow();
  expect(() => add('foo', [])).toThrow();
});

test('a CLI skill name the CLI would write differently is rejected, since its folders would never match', () => {
  for (const skill of ['Foo', 'foo-', 'foo.', 'a--b', 'a b', '-foo', '.foo', 'x'.repeat(256)]) {
    expect(() => add(skill, ['codex']), skill).toThrow();
    expect(() => drop(skill), skill).toThrow();
    expect(() => latest(skill), skill).toThrow();
  }
  for (const skill of ['foo', 'foo-bar', 'foo.bar', '9lives']) {
    expect(() => add(skill, ['codex']), skill).not.toThrow();
  }
});

test('a source that begins with a dash is rejected, so it never reaches the CLI as a flag', () => {
  for (const source of ['--full-depth', '-a']) {
    expect(() => add('foo', ['codex'], source), source).toThrow();
  }
});

test('every harness adapter has a name the skills CLI lists it under', () => {
  for (const adapter of adapters) {
    expect(cliLabel(adapter.skillsAgent), adapter.name).toBeTypeOf('string');
  }
});

test('a removal clears the global folder the skills CLI gives each adapter, and never ~/.codex/skills', () => {
  expect(clearedByRemoval).toEqual([
    '~/.agents/skills',
    '~/.claude/skills',
    '~/.config/opencode/skills',
    '~/.grok/skills',
    '~/.gemini/config/skills',
  ]);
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

test('present: a real folder whose files are the shared copy is the CLI copy, as when the CLI could not link', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'grok']);
  rmSync(join(dir, '.claude/skills/foo'));
  mkdirSync(join(dir, '.claude/skills/foo'));
  writeFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'skill foo\n');
  const [result] = await run(dir, skills, [add('foo', ['claude-code', 'grok'])]).results;
  expect(result).toMatchObject({ status: 'completed', detail: 'already holds' });
});

test('present: the lock naming the source is not enough, since an agent whose folder lacks the skill is missing it', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'grok']);
  // The lock still names the source, but Claude Code's link is gone.
  rmSync(join(dir, '.claude/skills/foo'));
  const { executor, results } = run(dir, skills, [add('foo', ['claude-code', 'grok'])]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([
    'add owner/repo --skill foo -g -a claude-code -y',
  ]);
  expect(existsSync(join(dir, '.claude/skills/foo/SKILL.md'))).toBe(true);
});

test('present: a folder of the name in a harness skills folder that is not the CLI copy is an unknown shape, left whole', async () => {
  for (const [agent, where] of [
    ['claude-code', '.claude/skills'],
    ['codex', '.codex/skills'],
    ['grok', '.grok/skills'],
  ] as const) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'owner/repo', ['codex']);
    // Someone's own skill of the same name, which the CLI lists for the agent all the same.
    mkdirSync(join(dir, where, 'foo'), { recursive: true });
    writeFileSync(join(dir, where, 'foo/SKILL.md'), 'mine');
    const { executor, results } = run(dir, skills, [add('foo', [agent], 'other/repo')]);
    const [result] = await results;
    expect(result?.status, where).toBe('failed');
    expect(result?.detail, where).toContain('skills.cli-skill does not know this shape');
    expect(result?.detail, where).toContain(`${where}/foo`);
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('add')),
      where,
    ).toEqual([]);
    expect(readFileSync(join(dir, where, 'foo/SKILL.md'), 'utf8'), where).toBe('mine');
  }
});

test('present: a skill from another source is added again for every agent', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'other/repo', ['claude-code', 'codex']);
  const { executor, results } = run(dir, skills, [add('foo', ['claude-code', 'codex'])]);
  expect((await results).map((r) => r.status)).toEqual(['completed']);
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([
    'add owner/repo --skill foo -g -a claude-code -a codex -y',
  ]);
});

/** A folder of the name a person made in `where`, with a file of their own beside its SKILL.md. */
const ownFolder = (dir: string, where: string) => {
  mkdirSync(join(dir, where, 'foo'), { recursive: true });
  writeFileSync(join(dir, where, 'foo/SKILL.md'), 'mine');
  writeFileSync(join(dir, where, 'foo/notes.txt'), 'precious');
};

test('a folder at the shared path that the CLI lock does not track is an unknown shape, left whole, whichever agents are declared', async () => {
  for (const agents of [
    ['codex'],
    ['opencode'],
    ['claude-code'],
    ['grok'],
    ['claude-code', 'codex'],
  ]) {
    for (const [state, op] of [
      ['present', add('foo', agents)],
      ['absent', drop('foo')],
    ] as const) {
      const dir = home();
      const skills = cli(dir);
      // The CLI lists it, as it lists any folder there with a SKILL.md, but with no source.
      ownFolder(dir, '.agents/skills');
      const { executor, results } = run(dir, skills, [op]);
      const [result] = await results;
      const label = `${agents.join('+')} ${state}`;
      expect(result?.status, label).toBe('failed');
      expect(result?.detail, label).toContain('skills.cli-skill does not know this shape');
      expect(result?.detail, label).toContain('~/.agents/skills/foo');
      expect(
        skillCalls(executor.calls).filter((c) => /^(add|remove)/.test(c)),
        label,
      ).toEqual([]);
      expect(readFileSync(join(dir, '.agents/skills/foo/notes.txt'), 'utf8'), label).toBe(
        'precious',
      );
    }
  }
});

test('present: a shared copy a person edited is backed up before a change of source replaces it', async () => {
  for (const agents of [['codex'], ['claude-code', 'grok'], ['claude-code', 'codex']]) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'other/repo', agents);
    writeFileSync(join(dir, '.agents/skills/foo/notes.txt'), 'edited by a person');
    const [result] = await run(dir, skills, [add('foo', agents)]).results;
    const label = agents.join('+');
    expect(result?.status, label).toBe('completed');
    expect(skills.lock.get('foo'), label).toBe('owner/repo');
    expect(there(join(dir, '.agents/skills/foo/notes.txt')), label).toBe(false);
    expect(
      readFileSync(join(dir, 'backups/home/.agents/skills/foo/notes.txt'), 'utf8'),
      label,
    ).toBe('edited by a person');
  }
});

test('present: every folder an add can replace is backed up first, the shared one and each declared agent', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'other/repo', ['claude-code', 'grok']);
  const [result] = await run(dir, skills, [add('foo', ['claude-code', 'grok'])]).results;
  expect(result?.status).toBe('completed');
  expect(lstatSync(join(dir, 'backups/home/.agents/skills/foo')).isDirectory()).toBe(true);
  for (const where of ['.claude/skills/foo', '.grok/skills/foo']) {
    expect(lstatSync(join(dir, 'backups/home', where)).isSymbolicLink(), where).toBe(true);
  }
});

/**
 * Each set of agents the CLI installs for, and where it puts the skill. One agent, or agents that
 * share one project skills folder, get a copy with no link; agents with different folders get the
 * shared copy and links.
 */
const placements: [agents: string[], folders: string[]][] = [
  [['claude-code'], ['.claude/skills/foo']],
  [['grok'], ['.grok/skills/foo']],
  [['antigravity'], ['.gemini/config/skills/foo']],
  [['codex'], ['.agents/skills/foo']],
  [['opencode'], ['.agents/skills/foo']],
  [
    ['claude-code', 'grok'],
    ['.agents/skills/foo', '.claude/skills/foo', '.grok/skills/foo'],
  ],
  [
    ['claude-code', 'codex'],
    ['.agents/skills/foo', '.claude/skills/foo'],
  ],
  [
    ['claude-code', 'antigravity'],
    ['.agents/skills/foo', '.claude/skills/foo', '.gemini/config/skills/foo'],
  ],
  // Antigravity's project folder is the shared one, so these copy, and Antigravity's is a real folder.
  [
    ['codex', 'antigravity'],
    ['.agents/skills/foo', '.gemini/config/skills/foo'],
  ],
  [['codex', 'opencode'], ['.agents/skills/foo']],
];

test('a skill the CLI installs for each set of agents verifies, holds on a second run, and is removed with a backup', async () => {
  for (const [agents, folders] of placements) {
    const label = agents.join('+');
    const dir = home();
    const skills = cli(dir, ['claude-code', 'codex', 'opencode', 'grok']);
    const first = run(dir, skills, [add('foo', agents)]);
    expect((await first.results)[0], label).toMatchObject({
      status: 'completed',
      detail: 'skills add',
    });
    const all = ['.agents/skills/foo', ...placements.flatMap(([, f]) => f)];
    expect([...new Set(all)].filter((f) => there(join(dir, f))).toSorted(), label).toEqual(
      folders.toSorted(),
    );

    const second = run(dir, skills, [add('foo', agents)]);
    expect((await second.results)[0], label).toMatchObject({
      status: 'completed',
      detail: 'already holds',
    });
    expect(
      skillCalls(second.executor.calls).filter((c) => c.startsWith('add')),
      label,
    ).toEqual([]);

    const removed = run(dir, skills, [drop('foo')]);
    if (agents.includes('antigravity') && folders.includes('.agents/skills/foo')) {
      // With a shared copy and ~/.gemini in place the CLI also lists the skill for Gemini CLI,
      // which handspike does not know, so the removal stops untouched.
      expect((await removed.results)[0]?.detail, label).toContain('Gemini CLI');
      expect(skills.removed, label).toEqual([]);
      continue;
    }
    expect((await removed.results)[0], label).toMatchObject({
      status: 'completed',
      detail: 'skills remove',
    });
    expect(skills.removed.length, label).toBeGreaterThan(0);
    for (const path of skills.removed) {
      expect(there(path), path).toBe(false);
      expect(there(join(dir, 'backups/home', path.slice(dir.length + 1))), path).toBe(true);
    }
    expect(
      folders.filter((f) => there(join(dir, f))),
      label,
    ).toEqual([]);
    const again = run(dir, skills, [drop('foo')]);
    expect((await again.results)[0], label).toMatchObject({
      status: 'completed',
      detail: 'already holds',
    });
  }
});

test('a real folder in a harness folder, with no shared copy, is the CLI copy only when the lock tracks the skill', async () => {
  for (const [agent, where] of [
    ['claude-code', '.claude/skills'],
    ['grok', '.grok/skills'],
    ['antigravity', '.gemini/config/skills'],
  ] as const) {
    for (const [state, op] of [
      ['present', add('foo', [agent])],
      ['absent', drop('foo')],
    ] as const) {
      const dir = home();
      const skills = cli(dir, ['claude-code', 'grok', 'antigravity']);
      // The CLI lists it for the agent, untracked: a person made it.
      ownFolder(dir, where);
      const { executor, results } = run(dir, skills, [op]);
      const [result] = await results;
      const label = `${where} ${state}`;
      expect(result?.status, label).toBe('failed');
      expect(result?.detail, label).toContain(`~/${where}/foo`);
      expect(
        skillCalls(executor.calls).filter((c) => /^(add|remove)/.test(c)),
        label,
      ).toEqual([]);
      expect(readFileSync(join(dir, where, 'foo/notes.txt'), 'utf8'), label).toBe('precious');
    }
  }
});

test('present: a lone copy the lock tracks from another source is backed up, then replaced from the declared one', async () => {
  for (const agent of ['claude-code', 'grok', 'antigravity']) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'other/repo', [agent]);
    const where =
      agent === 'claude-code' ? '.claude' : agent === 'grok' ? '.grok' : '.gemini/config';
    writeFileSync(join(dir, where, 'skills/foo/notes.txt'), 'edited by a person');
    const first = run(dir, skills, [add('foo', [agent])]);
    expect(
      (await first.results).map((r) => r.status),
      agent,
    ).toEqual(['completed']);
    expect(skills.lock.get('foo'), agent).toBe('owner/repo');
    expect(
      readFileSync(join(dir, 'backups/home', where, 'skills/foo/notes.txt'), 'utf8'),
      agent,
    ).toBe('edited by a person');
    const again = run(dir, skills, [add('foo', [agent])]);
    expect(
      (await again.results).map((r) => r.detail),
      agent,
    ).toEqual(['already holds']);
  }
});

test('a marked folder, or a link that leads elsewhere, in a harness folder with no shared copy is not a lone copy', async () => {
  const marked = (dir: string) => {
    mkdirSync(join(dir, '.claude/skills/foo'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/foo/SKILL.md'), 'skill foo\n');
    writeFileSync(join(dir, '.claude/skills/foo', SKILL_MARKER), 'marker');
  };
  const elsewhere = (dir: string) => {
    mkdirSync(join(dir, 'workspace/foo'), { recursive: true });
    writeFileSync(join(dir, 'workspace/foo/SKILL.md'), 'skill foo\n');
    mkdirSync(join(dir, '.claude/skills'), { recursive: true });
    symlinkSync(join(dir, 'workspace/foo'), join(dir, '.claude/skills/foo'));
  };
  for (const [name, make] of [
    ['marked', marked],
    ['elsewhere', elsewhere],
  ] as const) {
    const dir = home();
    const skills = cli(dir);
    skills.lock.set('foo', 'owner/repo');
    make(dir);
    const { executor, results } = run(dir, skills, [add('foo', ['claude-code'])]);
    const [result] = await results;
    expect(result?.status, name).toBe('failed');
    expect(result?.detail, name).toContain('~/.claude/skills/foo');
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('add')),
      name,
    ).toEqual([]);
    expect(existsSync(join(dir, '.claude/skills/foo/SKILL.md')), name).toBe(true);
  }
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

test('absent: removing a CLI skill names every adapter agent, and saves every folder the CLI deletes first', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex', 'opencode', 'grok']);
  const { executor, results } = run(dir, skills, [drop('foo')]);
  expect((await results)[0]?.status).toBe('completed');
  expect(skillCalls(executor.calls)).toContain(removal);
  expect(skills.removed.length).toBeGreaterThan(0);
  for (const path of skills.removed) {
    expect(there(path), path).toBe(false);
    expect(there(join(dir, 'backups/home', path.slice(dir.length + 1))), path).toBe(true);
  }
  expect(skills.lock.has('foo')).toBe(false);
});

test('absent: a folder of the name under an agent handspike does not know is an unknown shape, and is left', async () => {
  const dir = home();
  const skills = cli(dir, ['claude-code', 'codex', 'cursor']);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  mkdirSync(join(dir, '.cursor/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.cursor/skills/foo/SKILL.md'), 'my own cursor skill');
  const { executor, results } = run(dir, skills, [drop('foo')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.cli-skill does not know this shape');
  expect(result?.detail).toContain('Cursor');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('remove'))).toEqual([]);
  expect(readFileSync(join(dir, '.cursor/skills/foo/SKILL.md'), 'utf8')).toBe(
    'my own cursor skill',
  );
});

test('absent: where Antigravity is installed the CLI also finds Gemini CLI, which handspike does not know', async () => {
  const dir = home();
  const skills = cli(dir, ['claude-code', 'antigravity']);
  skills.install('foo', 'owner/repo', ['claude-code', 'antigravity']);
  const { executor, results } = run(dir, skills, [drop('foo')]);
  const [result] = await results;
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('Gemini CLI');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('remove'))).toEqual([]);
  expect(existsSync(join(dir, '.agents/skills/foo/SKILL.md'))).toBe(true);
});

test('absent: a shared copy or lock entry the CLI keeps fails the operation, never reported absent', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code']);
  const program = skills.program;
  // The CLI keeps the shared copy when an agent it finds installed, and that the removal does not
  // name, still has the skill; here it keeps it whatever happens.
  const executor = scriptedExecutor(dir, {
    mise: (args, options) =>
      args.includes('remove') ? { code: 0, stdout: 'Done!', stderr: '' } : program(args, options),
  });
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [drop('foo')],
  );
  expect(result?.status).toBe('failed');
});

test('absent: a folder in a folder the removal clears that is not the CLI copy is an unknown shape', async () => {
  for (const where of ['.claude/skills', '.grok/skills', '.config/opencode/skills']) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'owner/repo', ['codex']);
    // The CLI never installed this one, though it lists it for the agent of that folder.
    mkdirSync(join(dir, where, 'foo'), { recursive: true });
    writeFileSync(join(dir, where, 'foo/SKILL.md'), 'mine');
    const { executor, results } = run(dir, skills, [drop('foo')]);
    const [result] = await results;
    expect(result?.status, where).toBe('failed');
    expect(result?.detail, where).toContain('skills.cli-skill does not know this shape');
    expect(result?.detail, where).toContain(`${where}/foo`);
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('remove')),
      where,
    ).toEqual([]);
    expect(readFileSync(join(dir, where, 'foo/SKILL.md'), 'utf8'), where).toBe('mine');
    expect(existsSync(join(dir, 'backups')), where).toBe(false);
  }
});

test('absent: a real folder whose files are the shared copy is cleared with it', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['codex']);
  mkdirSync(join(dir, '.grok/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.grok/skills/foo/SKILL.md'), 'skill foo\n');
  const [result] = await run(dir, skills, [drop('foo')]).results;
  expect(result?.status).toBe('completed');
  expect(there(join(dir, '.grok/skills/foo'))).toBe(false);
  expect(there(join(dir, 'backups/home/.grok/skills/foo/SKILL.md'))).toBe(true);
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

test('absent: a folder handspike installed is saved before the CLI clears it, and does not block the removal', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['codex']);
  mkdirSync(join(dir, '.claude/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/foo', SKILL_MARKER), 'marker');
  const [result] = await run(dir, skills, [drop('foo')]).results;
  expect(result?.status).toBe('completed');
  expect(existsSync(join(dir, 'backups/home/.claude/skills/foo', SKILL_MARKER))).toBe(true);
});

test('absent: a folder whose marker is a link or a folder is not one handspike installed, and blocks the removal', async () => {
  for (const marker of ['link', 'folder'] as const) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'owner/repo', ['codex']);
    mkdirSync(join(dir, '.claude/skills/foo'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/foo/notes.txt'), 'a person wrote this');
    if (marker === 'link') {
      writeFileSync(join(dir, 'elsewhere'), 'a file');
      symlinkSync(join(dir, 'elsewhere'), join(dir, '.claude/skills/foo', SKILL_MARKER));
    } else {
      mkdirSync(join(dir, '.claude/skills/foo', SKILL_MARKER));
    }
    const { executor, results } = run(dir, skills, [drop('foo')]);
    const [result] = await results;
    expect(result?.status, marker).toBe('failed');
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('remove')),
      marker,
    ).toEqual([]);
    expect(readFileSync(join(dir, '.claude/skills/foo/notes.txt'), 'utf8'), marker).toBe(
      'a person wrote this',
    );
  }
});

test('absent: the CLI never clears ~/.codex/skills, so the removal neither looks at nor saves it', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  mkdirSync(join(dir, '.codex/skills/foo'), { recursive: true });
  writeFileSync(join(dir, '.codex/skills/foo/SKILL.md'), 'mine');
  const [result] = await run(dir, skills, [drop('foo')]).results;
  expect(result?.status).toBe('completed');
  expect(readFileSync(join(dir, '.codex/skills/foo/SKILL.md'), 'utf8')).toBe('mine');
  expect(there(join(dir, 'backups/home/.codex'))).toBe(false);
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
  expect([skillsLatest.privilege, skillsLatest.version]).toEqual(['user', 2]);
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

test("latest: a folder of the skill's name that is not the CLI copy is backed up, and the update still runs", async () => {
  for (const where of ['.grok/skills/foo', '.claude/skills/foo']) {
    const dir = home();
    const skills = cli(dir);
    skills.install('foo', 'owner/repo', ['codex']);
    skills.outdated.add('foo');
    mkdirSync(join(dir, where), { recursive: true });
    writeFileSync(join(dir, where, 'notes.txt'), 'a person wrote this');
    const { executor, results } = run(dir, skills, [latest('foo')]);
    await results;
    // Which folders the CLI updates is the CLI's to decide; handspike keeps a copy of each it knows.
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('update')),
      where,
    ).toEqual(['update foo -g -y']);
    expect(readFileSync(join(dir, 'backups/home', where, 'notes.txt'), 'utf8'), where).toBe(
      'a person wrote this',
    );
  }
});

test('latest: every copy of an outdated skill is backed up before the update replaces it', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  skills.install('bar', 'owner/repo', ['codex']);
  skills.outdated.add('foo');
  writeFileSync(join(dir, '.agents/skills/foo/notes.txt'), 'edited by a person');
  const [result] = await run(dir, skills, [latest('bar', 'foo')]).results;
  expect(result?.status).toBe('completed');
  expect(readFileSync(join(dir, 'backups/home/.agents/skills/foo/notes.txt'), 'utf8')).toBe(
    'edited by a person',
  );
  expect(lstatSync(join(dir, 'backups/home/.claude/skills/foo')).isSymbolicLink()).toBe(true);
  // A skill that is not outdated is not about to be replaced, so it is not backed up.
  expect(existsSync(join(dir, 'backups/home/.agents/skills/bar'))).toBe(false);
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
    // What the CLI prints when a source cannot be reached: it still exits 0.
    [
      'Checking for skill updates…\n\nFetching 1 source…\nChecking skills from source: owner/repo\n  ✗ Failed to check skills from owner/repo\n✓ All global skills are up to date\n\n',
      0,
    ],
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
  expect(skills.lock.has('foo')).toBe(false);
  for (const where of ['.claude/skills', '.codex/skills']) {
    expect(readFileSync(join(dir, where, 'foo/SKILL.md'), 'utf8')).toBe('mine');
    expect(existsSync(join(dir, where, 'foo', SKILL_MARKER))).toBe(true);
  }
  expect(existsSync(join(dir, '.agents/skills/foo'))).toBe(false);
});

test('a variable that moves a folder the skills CLI installs into makes a CLI skill an unknown shape, untouched', async () => {
  for (const [name, value] of [
    ['CLAUDE_CONFIG_DIR', '/elsewhere/claude'],
    ['CLAUDE_CONFIG_DIR', '  /elsewhere/claude  '],
    ['GROK_HOME', '/elsewhere/grok'],
    ['XDG_CONFIG_HOME', '/elsewhere/config'],
    // The CLI does not trim this one, so a blank value is a folder of its own.
    ['XDG_CONFIG_HOME', '   '],
    // The root is a folder too, not an unset variable.
    ['CLAUDE_CONFIG_DIR', '/'],
    // A value is read whole: its first line being the usual folder does not make it that folder.
    ['CLAUDE_CONFIG_DIR', '~/.claude\n/elsewhere'],
  ] as const) {
    const dir = home();
    const skills = cli(dir);
    const { executor, results } = run(
      dir,
      skills,
      [
        operation(skillsCliSkill, { state: 'absent', skill: 'foo' }),
        operation(skillsCliSkill, {
          state: 'present',
          skill: 'bar',
          source: 'owner/repo',
          agents: ['claude-code'],
        }),
      ],
      { [name]: value.replace('~', dir) },
    );
    const done = await results;
    expect(done.map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(done[0]?.detail).toContain(name);
    // Nothing but the reads of the environment ran: no list, no add, no remove.
    expect(executor.calls.filter((call) => !call.includes('env'))).toEqual([]);
  }
});

test("a read of the CLI's environment that fails is not a variable left unset: the skill fails untouched", async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code', 'codex']);
  const program = skills.program;
  const executor = scriptedExecutor(dir, {
    mise: (args, options) =>
      args.includes('env')
        ? { code: 1, stdout: '', stderr: 'mise ERROR could not read its config\n' }
        : program(args, options),
  });
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [drop('foo')],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('could not read');
  expect(skillCalls(executor.calls)).toEqual([]);
  expect(existsSync(join(dir, '.agents/skills/foo'))).toBe(true);
});

test('a warning mise prints as it reads the environment leaves an unset variable unset', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.envWarning =
    'mise WARN  unknown field in ~/.config/mise/config.toml:2:1: settings.example\n';
  const { results } = run(dir, skills, [
    operation(skillsCliSkill, { state: 'absent', skill: 'foo' }),
  ]);
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
});

test("another variable's value holding a line that starts like a folder variable is not that variable being set", async () => {
  const dir = home();
  const skills = cli(dir);
  const { results } = run(
    dir,
    skills,
    [operation(skillsCliSkill, { state: 'absent', skill: 'foo' })],
    { NOTES: 'first\nCLAUDE_CONFIG_DIR=/elsewhere/claude\nGROK_HOME=/elsewhere/grok' },
  );
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
});

test('a variable set to the folder the CLI uses anyway, blank, or CODEX_HOME changes nothing', async () => {
  const dir = home();
  const skills = cli(dir);
  const { results } = run(
    dir,
    skills,
    [operation(skillsCliSkill, { state: 'absent', skill: 'foo' })],
    {
      XDG_CONFIG_HOME: join(dir, '.config'),
      CLAUDE_CONFIG_DIR: ` ${join(dir, '.claude')}/ `,
      // The CLI falls back to the usual folder for a value that is empty once trimmed.
      GROK_HOME: '   ',
      // It changes only how the CLI finds Codex, not where a folder is.
      CODEX_HOME: '/elsewhere/codex',
    },
  );
  expect((await results).map((r) => [r.status, r.detail])).toEqual([
    ['completed', 'already holds'],
  ]);
});

test('each skills folder is listed once for all the skills of a run, and again after an apply', async () => {
  const dir = home();
  const skills = cli(dir);
  const scripted = scriptedExecutor(dir, {
    env: () => ({ code: 0, stdout: '', stderr: '' }),
    mise: skills.program,
  });
  const listed: string[] = [];
  const executor = {
    ...scripted,
    list: async (path: string) => {
      listed.push(path);
      return scripted.list(path);
    },
  };
  const ctx = {
    executor,
    formulas: builtInFormulas,
    backupDir: join(dir, 'backups'),
    secrets: [],
    starting: async () => {},
  };
  const skillsDirs = [
    '.agents/skills',
    '.claude/skills',
    '.codex/skills',
    '.config/opencode/skills',
    '.grok/skills',
    '.gemini/config/skills',
  ].map((d) => join(dir, d));
  const listings = () => skillsDirs.map((d) => listed.filter((l) => l === d).length);

  await runOperations(ctx, [drop('one'), drop('two'), drop('three')]);
  expect(listings()).toEqual([1, 1, 1, 1, 1, 1]);

  // An add that leaves a loosely named folder behind: verify must see it, not the listing from
  // before the apply.
  listed.length = 0;
  const writes = scriptedExecutor(dir, {
    env: () => ({ code: 0, stdout: '', stderr: '' }),
    mise: (args, options) => {
      const result = skills.program(args, options);
      if (args.includes('add')) {
        mkdirSync(join(dir, '.claude/skills/foo_bar'), { recursive: true });
      }
      return result;
    },
  });
  const [result] = await runOperations({ ...ctx, executor: writes }, [
    add('foo-bar', ['claude-code']),
  ]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('foo_bar');
});

test('a folder whose name the CLI would match loosely with the skill is an unknown shape, and nothing runs', async () => {
  for (const [where, state] of [
    ['.claude/skills/foo_bar', 'present'],
    ['.agents/skills/foo_bar', 'present'],
    ['.claude/skills/foo-_bar', 'present'],
    ['.claude/skills/foo_-bar', 'present'],
    ['.grok/skills/foo__bar', 'absent'],
    ['.grok/skills/Foo Bar', 'present'],
    ['.claude/skills/foo_bar', 'absent'],
  ] as const) {
    const dir = home();
    const skills = cli(dir);
    mkdirSync(join(dir, where), { recursive: true });
    writeFileSync(join(dir, where, 'notes.txt'), 'a person wrote this');
    const op = state === 'present' ? add('foo-bar', ['claude-code', 'grok']) : drop('foo-bar');
    const { executor, results } = run(dir, skills, [op]);
    const [result] = await results;
    const label = `${state} ${where}`;
    expect(result?.status, label).toBe('failed');
    expect(result?.detail, label).toContain('skills.cli-skill does not know this shape');
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('add') || c.startsWith('remove')),
      label,
    ).toEqual([]);
    expect(readFileSync(join(dir, where, 'notes.txt'), 'utf8'), label).toBe('a person wrote this');
  }
});

test('a CLI skill name with an underscore is rejected, since the CLI matches it loosely', () => {
  expect(() => add('foo_bar', ['claude-code'])).toThrow();
  expect(() => drop('foo_bar')).toThrow();
  expect(() => latest('foo_bar')).toThrow();
});

test('absent: a name the CLI lists only for a folder of another name is an unknown shape, and no removal runs', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('bar', 'example.com', ['claude-code', 'codex']);
  const program = skills.program;
  const executor = scriptedExecutor(dir, {
    // As the real CLI lists a folder by the name in its SKILL.md: `mine`, named example.com.
    mise: (args, options) =>
      args.includes('list')
        ? {
            code: 0,
            stdout: JSON.stringify([
              { name: 'bar', agents: ['Claude Code', 'Codex'], source: 'example.com' },
              { name: 'example.com', agents: ['Claude Code'], source: null },
            ]),
            stderr: '',
          }
        : program(args, options),
  });
  const [result] = await runOperations(
    {
      executor,
      formulas: builtInFormulas,
      backupDir: join(dir, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    [drop('example.com')],
  );
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('skills.cli-skill does not know this shape');
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('remove'))).toEqual([]);
  expect(existsSync(join(dir, '.agents/skills/bar/SKILL.md'))).toBe(true);
});

test('present: a skill the CLI lists from the full path of a ~/ source holds, and is not added again', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', `${dir}/src/skills`, ['claude-code']);
  const { executor, results } = run(dir, skills, [add('foo', ['claude-code'], '~/src/skills')]);
  expect((await results)[0]).toMatchObject({ status: 'completed', detail: 'already holds' });
  expect(skillCalls(executor.calls).filter((c) => c.startsWith('add'))).toEqual([]);
});

test('present: apply compares the declared and the listed source in their ~/ form, so it adds only for the agents that lack the skill', async () => {
  // The CLI lists the source in one form, and the layers declare it in the other.
  for (const forms of [
    (dir: string) => ({ listed: `${dir}/src/skills`, declared: '~/src/skills' }),
    (dir: string) => ({ listed: '~/src/skills', declared: `${dir}/src/skills` }),
  ]) {
    const dir = home();
    const { listed, declared } = forms(dir);
    const skills = cli(dir);
    skills.install('foo', listed, ['claude-code']);
    const { executor, results } = run(dir, skills, [add('foo', ['claude-code', 'grok'], declared)]);
    expect((await results)[0]?.status, declared).toBe('completed');
    expect(
      skillCalls(executor.calls).filter((c) => c.startsWith('add')),
      declared,
    ).toEqual([`add ${declared} --skill foo -g -a grok -y`]);
  }
});

// --- drift (ADR-0032) ---------------------------------------------------------------------------

/**
 * A mise for re-checking: `ls --installed --json npm:skills` lists the CLI when `installed`, and
 * the rest goes to the scripted CLI. Every environment it was run with is recorded.
 */
function readOnlyMise(skills: Cli, installed: boolean) {
  const envs: (Record<string, string> | undefined)[] = [];
  const program = (args: readonly string[], options?: RunOptions): RunResult | undefined => {
    envs.push(options?.env);
    if (args[0] === 'ls') {
      const listed = installed ? [{ version: '1.9.0', installed: true, active: false }] : [];
      return { code: 0, stdout: JSON.stringify(listed), stderr: '' };
    }
    return skills.program(args, options);
  };
  return { program, envs };
}

test('skills.cli-skill keeps a present skill as declared, and a removal retires it', () => {
  const present = {
    state: 'present' as const,
    skill: 'foo',
    source: 'owner/repo',
    agents: ['claude-code'],
  };
  const found = { listed: null, held: [], copies: [] };
  expect(recordOf(skillsCliSkill, present, found)).toEqual(present);
  expect(
    keep(skillsCliSkill as Formula, { state: 'absent', skill: 'foo' }, found, '/home/user'),
  ).toEqual({
    kind: 'retire',
  });
});

test('skills.cli-skill: a skill removed by hand has drifted, and the re-check runs mise offline and never installing', async () => {
  const dir = home();
  const skills = cli(dir);
  skills.install('foo', 'owner/repo', ['claude-code']);
  const mise = readOnlyMise(skills, true);
  const executor = scriptedExecutor(dir, {
    env: () => ({ code: 0, stdout: '', stderr: '' }),
    mise: mise.program,
  });
  const recorded = recordOf(
    skillsCliSkill,
    { state: 'present', skill: 'foo', source: 'owner/repo', agents: ['claude-code'] },
    { listed: null, held: [], copies: [] },
  );
  expect((await recheckOf(skillsCliSkill, executor, recorded)).outcome).toBe('holds');
  rmSync(join(dir, '.claude/skills/foo'), { recursive: true });
  expect((await recheckOf(skillsCliSkill, executor, recorded)).outcome).toBe('drifted');
  expect(mise.envs.length).toBeGreaterThan(0);
  expect(mise.envs.every((env) => env?.MISE_OFFLINE === '1' && env.MISE_AUTO_INSTALL === '0')).toBe(
    true,
  );
});

test('skills.cli-skill is unchecked when the skills CLI is not installed, and nothing runs it', async () => {
  const dir = home();
  const skills = cli(dir);
  const mise = readOnlyMise(skills, false);
  const executor = scriptedExecutor(dir, { mise: mise.program });
  const recorded = {
    state: 'present',
    skill: 'foo',
    source: 'owner/repo',
    agents: ['claude-code'],
  };
  const result = await recheckOf(skillsCliSkill, executor, recorded);
  expect(result.outcome).toBe('unchecked');
  expect(result.detail).toContain('not installed');
  expect(executor.calls.filter((c) => c.includes('exec'))).toEqual([]);
});

test('skills.latest keeps nothing: it only moves skills that skills.cli-skill keeps', () => {
  expect(
    keep(skillsLatest as Formula, { skills: ['foo'] }, { outdated: [] }, '/home/user'),
  ).toEqual({
    kind: 'none',
  });
});
