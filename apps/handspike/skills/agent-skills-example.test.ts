import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { renderFiles } from '@handspike/engine/plan/files.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, test } from 'vite-plus/test';

import { skillExample } from './examples.js';

// The skill's page on agent skills and instructions files. Its checkout step runs in the real Bash
// with the real Git. The rig proof shows what each real harness loads.

const example = skillExample('references/agent-skills.md').files;
const pinned = '0123456789abcdef0123456789abcdef01234567';
const recipesFile = 'layers/base/recipes.yaml';

async function composed(tags: string[], recipes = example.get(recipesFile)!) {
  const checkout = makeScratchDirectory('agent-skills-fleet');
  for (const [path, text] of [...example, [recipesFile, recipes] as const]) {
    mkdirSync(dirname(join(checkout, path)), { recursive: true });
    writeFileSync(join(checkout, path), text);
  }
  return compose(checkout, hostSchema.parse({ name: 'node-a', os: 'debian', tags }));
}

/** Where each declared link of a Node leads. */
async function links(tags: string[]) {
  const { entries } = await composed(tags);
  return Object.fromEntries(
    [...entries].flatMap(([path, entry]) => ('link' in entry ? [[path, entry.link]] : [])),
  );
}

/** The instructions file each harness of a Node gets. */
async function instructions(tags: string[]) {
  const files = await renderFiles(await composed(tags));
  const text = (path: string) => files.find((file) => file.path === path)?.content ?? '';
  return {
    antigravity: text('~/.gemini/GEMINI.md'),
    claude: text('~/.claude/CLAUDE.md'),
    codex: text('~/.codex/AGENTS.md'),
    grok: text('~/.grok/AGENTS.md'),
    opencode: text('~/.config/opencode/AGENTS.md'),
  };
}

describe('a skill', () => {
  const store = '~/.local/share/fleet-skills';
  const everywhere = {
    '~/.agents/skills/release-notes': `${store}/own/release-notes`,
    '~/.agents/skills/review': `${store}/community/skills/review`,
    '~/.claude/skills/claude-commits': `${store}/own/claude-commits`,
    '~/.claude/skills/release-notes': `${store}/own/release-notes`,
    '~/.claude/skills/review': `${store}/community/skills/review`,
  };

  test('is linked for every harness, or for Claude Code alone', async () => {
    expect(await links([])).toEqual(everywhere);
  });

  test('of a tag reaches only the Nodes with the tag', async () => {
    expect(await links(['work'])).toEqual({
      ...everywhere,
      '~/.agents/skills/incident': `${store}/community/skills/incident`,
      '~/.claude/skills/incident': `${store}/community/skills/incident`,
    });
  });
});

test('a shared rule reaches all five instructions files, and the others only where they belong', async () => {
  const shared = 'Say what changed, then why.';
  const work = 'Name the ticket in every commit.';
  const claude = 'Never add a co-author line to a commit.';
  const everywhere = Object.values(await instructions([]));
  expect(everywhere).toHaveLength(5);
  for (const text of everywhere) {
    expect(text).toContain(shared);
    expect(text).not.toContain(work);
  }
  const { claude: forClaude, ...others } = await instructions(['work']);
  expect(forClaude).toContain(claude);
  expect(forClaude).toContain(work);
  for (const text of Object.values(others)) {
    expect(text).toContain(work);
    expect(text).not.toContain(claude);
  }
});

describe('the pinned checkout', () => {
  const skill = '.local/share/fleet-skills/community/skills/review/SKILL.md';
  let home = '';
  let remote = '';
  let first = '';
  let second = '';

  function git(folder: string, ...args: string[]) {
    const ran = Bun.spawnSync(
      ['git', '-c', 'user.name=user', '-c', 'user.email=user@example.com', ...args],
      {
        cwd: folder,
        env: { GIT_CONFIG_NOSYSTEM: '1', HOME: home, PATH: '/usr/bin:/bin' },
      },
    );
    expect(ran.exitCode, ran.stderr.toString()).toBe(0);
    return ran.stdout.toString().trim();
  }

  function commit(text: string) {
    const folder = join(remote, 'skills/review');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), text);
    git(remote, 'add', '-A');
    git(remote, 'commit', '-qm', text);
    return git(remote, 'rev-parse', 'HEAD');
  }

  beforeEach(() => {
    home = makeScratchDirectory('agent-skills');
    remote = makeScratchDirectory('agent-skills-remote');
    git(remote, 'init', '-q');
    first = commit('one');
    second = commit('two');
  });

  /** Runs a body of the step for `sha`, as the Agent does, and answers its exit code. */
  async function run(body: 'check' | 'apply' | 'down', sha = first) {
    const recipes = example
      .get(recipesFile)!
      .replace('https://example.com/org/skills.git', `file://${remote}`)
      .replace(pinned, sha);
    const step = (await composed([], recipes)).scripts.get('community.checkout')!;
    return Bun.spawnSync(['/bin/bash', '--noprofile', '--norc', '-c', step[body]!], {
      cwd: home,
      env: {
        ...(step.inputs as Record<string, string>),
        GIT_CONFIG_NOSYSTEM: '1',
        HANDSPIKE_STATE: step.state,
        HOME: home,
        PATH: '/usr/bin:/bin',
      },
    }).exitCode;
  }
  const text = () => readFileSync(join(home, skill), 'utf8');

  test('is absent, then holds the pinned commit and not the newest', async () => {
    expect(await run('check')).toBe(1);
    expect(await run('apply')).toBe(0);
    expect(await run('check')).toBe(0);
    expect(text()).toBe('one');
  });

  test('moves to a new commit', async () => {
    await run('apply');
    expect(await run('check', second)).toBe(2);
    expect(await run('apply', second)).toBe(0);
    expect(await run('check', second)).toBe(0);
    expect(text()).toBe('two');
  });

  test('reports an edited and a deleted file, and restores both without the remote', async () => {
    await run('apply');
    rmSync(remote, { recursive: true });
    writeFileSync(join(home, skill), 'edited');
    expect(await run('check')).toBe(2);
    expect(await run('apply')).toBe(0);
    expect(text()).toBe('one');
    rmSync(join(home, skill));
    expect(await run('check')).toBe(2);
    expect(await run('apply')).toBe(0);
    expect(await run('check')).toBe(0);
  });

  test('keeps the old commit when the new one cannot be fetched', async () => {
    await run('apply');
    expect(await run('apply', 'f'.repeat(40))).not.toBe(0);
    expect(await run('check')).toBe(0);
    expect(text()).toBe('one');
  });

  test('finishes a first download that failed', async () => {
    expect(await run('apply', 'f'.repeat(40))).not.toBe(0);
    expect(await run('check')).toBe(2);
    expect(await run('apply')).toBe(0);
    expect(await run('check')).toBe(0);
  });

  test('never touches a Git repository that holds the home folder', async () => {
    git(home, 'init', '-q');
    writeFileSync(join(home, 'mine'), 'mine');
    git(home, 'add', 'mine');
    git(home, 'commit', '-qm', 'mine');
    const before = git(home, 'rev-parse', 'HEAD');
    mkdirSync(join(home, '.local/share/fleet-skills/community/.git'), { recursive: true });
    expect(await run('check')).toBe(2);
    expect(await run('apply')).toBe(0);
    expect(git(home, 'rev-parse', 'HEAD')).toBe(before);
    expect(readFileSync(join(home, 'mine'), 'utf8')).toBe('mine');
  });

  test('declared absent goes', async () => {
    await run('apply');
    expect(await run('down')).toBe(0);
    expect(await run('check')).toBe(1);
    expect(existsSync(join(home, '.local/share/fleet-skills/community'))).toBe(false);
  });
});
