import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { hostSchema } from '@handspike/engine/fleet/schema.js';
import { compose } from '@handspike/engine/layers/compose.js';
import { renderFiles } from '@handspike/engine/plan/files.js';
import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { beforeEach, describe, expect, onTestFinished, test } from 'vite-plus/test';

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

// The system's Git and the one a person's shell finds can treat the same file differently.
const gitFolders = [...new Set(['/usr/bin', dirname(Bun.which('git') ?? '/usr/bin/git')])];

describe.each(gitFolders)('the pinned checkout, with the Git in %s', (gitFolder) => {
  const searchPath = `${gitFolder}:/usr/bin:/bin`;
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
        env: { GIT_CONFIG_NOSYSTEM: '1', HOME: home, PATH: searchPath },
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
  async function run(body: 'check' | 'apply' | 'down', sha = first, from = `file://${remote}`) {
    const recipes = example
      .get(recipesFile)!
      .replace('https://example.com/org/skills.git', from)
      .replace(pinned, sha);
    const step = (await composed([], recipes)).scripts.get('community.checkout')!;
    // Not `spawnSync`: one test serves the remote from this process.
    return Bun.spawn(['/bin/bash', '--noprofile', '--norc', '-c', step[body]!], {
      cwd: home,
      env: {
        ...(step.inputs as Record<string, string>),
        GIT_CONFIG_NOSYSTEM: '1',
        HANDSPIKE_STATE: step.state,
        HOME: home,
        PATH: searchPath,
      },
      stderr: 'ignore',
      stdout: 'ignore',
    }).exited;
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

  test('downloads a commit again when the connection dropped part way', async () => {
    await run('apply');
    // A remote that sends the start of a download and then drops the connection.
    let whole = false;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        const asked = Bun.spawn(['git', 'http-backend'], {
          env: {
            CONTENT_TYPE: request.headers.get('content-type') ?? '',
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_HTTP_EXPORT_ALL: '1',
            GIT_PROJECT_ROOT: dirname(remote),
            GIT_PROTOCOL: request.headers.get('git-protocol') ?? '',
            HOME: home,
            HTTP_CONTENT_ENCODING: request.headers.get('content-encoding') ?? '',
            PATH: searchPath,
            PATH_INFO: url.pathname,
            QUERY_STRING: url.search.slice(1),
            REQUEST_METHOD: request.method,
          },
          stdin: new Uint8Array(await request.arrayBuffer()),
        });
        const answer = Buffer.from(await new Response(asked.stdout).arrayBuffer());
        const end = answer.indexOf('\r\n\r\n');
        const headers = new Headers(
          answer
            .subarray(0, end)
            .toString()
            .split('\r\n')
            .map((line) => line.split(/: (.*)/su).slice(0, 2) as [string, string]),
        );
        const body = answer.subarray(end + 4);
        if (whole || body.length < 1_000_000) {
          return new Response(body, { headers });
        }
        const cut = new ReadableStream({
          async start(stream) {
            stream.enqueue(body.subarray(0, body.length / 2));
            await Bun.sleep(200);
            stream.error(new Error('dropped'));
          },
        });
        return new Response(cut, { headers });
      },
    });
    onTestFinished(() => server.stop(true));
    const origin = `http://127.0.0.1:${String(server.port)}/${basename(remote)}`;
    for (let part = 0; part < 40; part++) {
      const bytes = crypto.getRandomValues(new Uint8Array(65536));
      writeFileSync(join(remote, `skills/review/part-${String(part)}`), bytes);
    }
    const next = commit('three');
    expect(await run('apply', next, origin)).not.toBe(0);
    expect(await run('check')).toBe(0);
    whole = true;
    expect(await run('apply', next, origin)).toBe(0);
    expect(await run('check', next)).toBe(0);
    expect(text()).toBe('three');
  });

  test("keeps the pinned bytes and sees an edit whatever the account's Git settings are", async () => {
    writeFileSync(join(home, '.gitconfig'), '[core]\n\tautocrlf = true\n\tignoreStat = true\n');
    const lines = commit('one\ntwo\n');
    expect(await run('apply', lines)).toBe(0);
    expect(await run('check', lines)).toBe(0);
    expect(text()).toBe('one\ntwo\n');
    writeFileSync(join(home, skill), 'edited');
    expect(await run('check', lines)).toBe(2);
    expect(await run('apply', lines)).toBe(0);
    expect(text()).toBe('one\ntwo\n');
    writeFileSync(join(home, skill), 'one\r\ntwo\r\n');
    expect(await run('check', lines)).toBe(2);
    expect(await run('apply', lines)).toBe(0);
    expect(text()).toBe('one\ntwo\n');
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
