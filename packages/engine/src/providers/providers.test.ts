import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { redacted } from '../capture/redact.js';
import { capture } from '../capture/run.js';
import type { CaptureContext, RunResult } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Host } from '../fleet/schema.js';
import { harnessProvider, SKILL_MARKER } from '../harness/adapter.js';
import type { CapturedSkill } from '../harness/adapter.js';
import { antigravity } from '../harness/antigravity.js';
import { claude } from '../harness/claude.js';
import { codex } from '../harness/codex.js';
import { grok } from '../harness/grok.js';
import { opencode } from '../harness/opencode.js';
import { brew } from './brew.js';
import { files, maxFileBytes, maxTotalBytes } from './files.js';
import { git, parseGitConfig } from './git.js';
import { handspike } from './handspike.js';
import { shell } from './shell.js';
import { skills as skillsProvider } from './skills.js';
import { workspaces } from './workspaces.js';

type Programs = Record<string, (args: readonly string[]) => RunResult>;

function context(
  home: string,
  programs: Programs = {},
  harnesses: Host['harnesses'] = [],
): CaptureContext {
  const memos = new Map<string, Promise<unknown>>();
  return {
    host: {
      name: 'box',
      os: 'darwin',
      roles: [],
      access: 'admin',
      lifecycle: 'long-lived',
      harnesses,
      tags: [],
      grants: [],
    },
    home,
    env: { SHELL: '/bin/zsh' },
    workspaceRoot: '~/workspaces',
    files: [],
    executor: scriptedExecutor(home),
    signal: new AbortController().signal,
    run: async (command, args) => programs[command]?.(args),
    memo: <T>(key: string, read: () => Promise<T>) => {
      if (!memos.has(key)) {
        memos.set(key, read());
      }
      return memos.get(key) as Promise<T>;
    },
  };
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: '' });
const home = () => makeScratchDirectory('home');

test('shell records present startup files, redacted, and lists the missing ones', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'export NPM_TOKEN=abc123\n');
  const [outcome] = await capture([shell], context(dir));
  expect(outcome).toMatchObject({ status: 'captured', summary: '1 startup files (.zshrc)' });
  const data = (
    outcome as { data: { files: { path: string; content: string }[]; missing: string[] } }
  ).data;
  expect(data.files[0]?.path).toBe('~/.zshrc');
  expect(data.files[0]?.content).not.toContain('abc123');
  expect(data.missing).toContain('~/.bashrc');
});

test('brew separates requested formulae from dependencies, and keeps the names and taps the planner matches on', async () => {
  const info = {
    formulae: [
      {
        name: 'gnupg',
        full_name: 'gnupg',
        tap: 'homebrew/core',
        aliases: ['gpg'],
        oldnames: [],
        installed: [{ version: '2.5', installed_on_request: true }],
      },
      {
        name: 'pcre',
        full_name: 'pcre',
        tap: 'homebrew/core',
        aliases: [],
        oldnames: [],
        installed: [{ version: '8', installed_on_request: false }],
      },
    ],
    casks: [
      {
        token: 'docker-desktop',
        full_token: 'docker-desktop',
        tap: 'homebrew/cask',
        old_tokens: ['docker'],
        installed: '4.0',
      },
    ],
  };
  // The real `brew tap-info --installed` also lists the official taps, as not installed.
  const tapInfo = [
    { name: 'homebrew/cask', installed: false, official: true, remote: null },
    { name: 'homebrew/core', installed: false, official: true, remote: null },
    {
      name: 'me/tools',
      installed: true,
      official: false,
      remote: 'https://user:example-live-token@example.com/tools.git',
      custom_remote: true,
    },
  ];
  const [outcome] = await capture(
    [brew],
    context(home(), {
      brew: (args) =>
        args[0] === 'info'
          ? ok(JSON.stringify(info))
          : args[0] === 'tap-info'
            ? ok(JSON.stringify(tapInfo))
            : args[0] === '--prefix'
              ? ok('/opt/homebrew\n')
              : ok(''),
    }),
  );
  expect(outcome).toMatchObject({
    status: 'captured',
    data: {
      // A user or token in the remote is left out of state (ADR-0028).
      taps: [{ name: 'me/tools', remote: 'https://example.com/tools.git' }],
      formulae: [
        { name: 'gnupg', version: '2.5', tap: 'homebrew/core', aliases: ['gpg'], oldnames: [] },
      ],
      dependencies: ['pcre'],
      casks: [
        { name: 'docker-desktop', version: '4.0', tap: 'homebrew/cask', old_tokens: ['docker'] },
      ],
    },
  });
});

test('brew reports absent when Homebrew is not installed', async () => {
  const [outcome] = await capture([brew], context(home()));
  expect(outcome).toMatchObject({ status: 'absent' });
});

test('claude records settings, skills, and user MCP servers, redacted and home-relative', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude', 'skills', 'deploy'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ theme: 'dark' }));
  writeFileSync(
    join(dir, '.claude', 'skills', 'deploy', 'SKILL.md'),
    '---\nname: deploy\ndescription: Ship it.\n---\n',
  );
  writeFileSync(
    join(dir, '.claude.json'),
    JSON.stringify({
      oauthAccount: { email: 'x' },
      mcpServers: { db: { command: join(dir, 'bin', 'db'), env: { DB_TOKEN: 's3cret' } } },
    }),
  );
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  expect(outcome).toMatchObject({
    status: 'captured',
    summary: '2.1.0 (Claude Code), 1 skills, 0 plugins, 1 MCP servers',
    data: {
      settings: { values: { theme: 'dark' } },
      skills: [{ name: 'deploy', description: 'Ship it.' }],
      mcpServers: { db: { command: '~/bin/db' } },
    },
  });
  const text = JSON.stringify(outcome);
  expect(text).not.toContain('s3cret');
  expect(text).not.toContain('oauthAccount');
});

test('capture marks the skill folders handspike installed, and hashes them without the marker', async () => {
  const dir = home();
  for (const name of ['by-handspike', 'by-hand']) {
    mkdirSync(join(dir, '.claude', 'skills', name), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', name, 'SKILL.md'), 'same\n');
  }
  writeFileSync(
    join(dir, '.claude', 'skills', 'by-handspike', SKILL_MARKER),
    'installed by handspike\n',
  );
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  const skills =
    outcome?.status === 'captured' ? (outcome.data as { skills: CapturedSkill[] }).skills : [];
  expect(skills.map((s) => [s.name, s.managed])).toEqual([
    ['by-hand', false],
    ['by-handspike', true],
  ]);
  expect(skills[0]?.sha256).toBe(skills[1]?.sha256 ?? '');
});

test('capture takes only a regular file as the marker, as the skills.folder formula does', async () => {
  const dir = home();
  for (const name of ['by-link', 'by-folder']) {
    mkdirSync(join(dir, '.claude', 'skills', name), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', name, 'SKILL.md'), 'same\n');
  }
  writeFileSync(join(dir, 'elsewhere'), 'a file\n');
  symlinkSync(join(dir, 'elsewhere'), join(dir, '.claude', 'skills', 'by-link', SKILL_MARKER));
  mkdirSync(join(dir, '.claude', 'skills', 'by-folder', SKILL_MARKER));
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  const found =
    outcome?.status === 'captured' ? (outcome.data as { skills: CapturedSkill[] }).skills : [];
  expect(found.map((s) => [s.name, s.managed])).toEqual([
    ['by-folder', false],
    ['by-link', false],
  ]);
});

test('a dangling link in a skill folder does not fail the capture, and changes the folder hash', async () => {
  const dir = home();
  for (const name of ['plain', 'linked']) {
    mkdirSync(join(dir, '.claude', 'skills', name), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', name, 'SKILL.md'), 'same\n');
  }
  symlinkSync('nowhere', join(dir, '.claude', 'skills', 'linked', 'ref'));
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  expect(outcome?.status).toBe('captured');
  const found =
    outcome?.status === 'captured' ? (outcome.data as { skills: CapturedSkill[] }).skills : [];
  expect(found.map((s) => s.name)).toEqual(['linked', 'plain']);
  expect(found[0]?.sha256).not.toBe(found[1]?.sha256);
});

test('everything under a marker-named folder or link leaves the hash, as the marker file does', async () => {
  const dir = home();
  for (const name of ['plain', 'marker-folder', 'marker-link']) {
    mkdirSync(join(dir, '.claude', 'skills', name), { recursive: true });
    writeFileSync(join(dir, '.claude', 'skills', name, 'SKILL.md'), 'same\n');
  }
  mkdirSync(join(dir, '.claude', 'skills', 'marker-folder', SKILL_MARKER, 'deep'), {
    recursive: true,
  });
  writeFileSync(join(dir, '.claude', 'skills', 'marker-folder', SKILL_MARKER, 'deep', 'x'), 'x\n');
  mkdirSync(join(dir, 'target'));
  writeFileSync(join(dir, 'target', 'y'), 'y\n');
  symlinkSync(join(dir, 'target'), join(dir, '.claude', 'skills', 'marker-link', SKILL_MARKER));
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  const found =
    outcome?.status === 'captured' ? (outcome.data as { skills: CapturedSkill[] }).skills : [];
  expect(found).toHaveLength(3);
  expect(new Set(found.map((s) => s.sha256)).size).toBe(1);
});

/** Writes `tree` (home-relative path to content) under `dir`, making each folder. */
function writeHome(dir: string, tree: Record<string, string>) {
  for (const [path, text] of Object.entries(tree)) {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** What a harness capture reports, for the sections a test reads. */
async function captured(adapter: typeof claude, dir: string, version: string) {
  const [outcome] = await capture(
    [harnessProvider(adapter)],
    context(dir, { [adapter.cli.program]: () => ok(version) }, [adapter.name]),
  );
  expect(outcome?.status).toBe('captured');
  return (outcome as { data: Record<string, any> }).data;
}

// A harness rewrites the home folder of a captured value as `~/` before it redacts, at each place it
// reads a config, so a secret's fingerprint is over the text that every host shares (ADR-0039). A
// site that redacts alone fingerprints the absolute path. The capture's final rewrite cannot undo
// that: a fingerprint holds no path. The values below are secret-named keys holding a home path.

/** What a secret holding `~/<rest>` is recorded as. */
const secretAt = (rest: string) => redacted(`~/${rest}`);

test('claude fingerprints the home paths of its settings and marketplaces in their ~/ form', async () => {
  const dir = home();
  writeHome(dir, {
    '.claude/settings.json': JSON.stringify({ token_path: join(dir, 'settings-key') }),
    '.claude/plugins/known_marketplaces.json': JSON.stringify({
      local: { source: { source: 'directory', token_path: join(dir, 'market-key') } },
    }),
  });
  const data = await captured(claude, dir, '2.1.0 (Claude Code)\n');
  expect(data.settings.values).toEqual({ token_path: secretAt('settings-key') });
  expect(data.marketplaces).toEqual({
    local: { source: 'directory', token_path: secretAt('market-key') },
  });
});

test('codex fingerprints the home paths of its settings and MCP servers in their ~/ form', async () => {
  const dir = home();
  writeHome(dir, {
    '.codex/config.toml': `token_path = "${join(dir, 'settings-key')}"\n[mcp_servers.db]\ncommand = "db"\ntoken_path = "${join(dir, 'mcp-key')}"\n`,
  });
  const data = await captured(codex, dir, 'codex-cli 0.1.0\n');
  expect(data.settings.values).toEqual({ token_path: secretAt('settings-key') });
  expect(data.mcpServers).toEqual({ db: { command: 'db', token_path: secretAt('mcp-key') } });
});

test('grok fingerprints the home paths of its settings and MCP servers in their ~/ form', async () => {
  const dir = home();
  writeHome(dir, {
    '.grok/config.toml': `token_path = "${join(dir, 'settings-key')}"\n[mcp_servers.db]\ncommand = "db"\ntoken_path = "${join(dir, 'mcp-key')}"\n`,
  });
  const data = await captured(grok, dir, 'grok 1.0.0\n');
  expect(data.settings.values).toEqual({ token_path: secretAt('settings-key') });
  expect(data.mcpServers).toEqual({ db: { command: 'db', token_path: secretAt('mcp-key') } });
});

test('opencode fingerprints the home paths of its settings and MCP servers in their ~/ form', async () => {
  const dir = home();
  writeHome(dir, {
    '.config/opencode/opencode.json': JSON.stringify({
      token_path: join(dir, 'settings-key'),
      mcp: { servers: { db: { type: 'local', token_path: join(dir, 'mcp-key') } } },
    }),
  });
  const data = await captured(opencode, dir, 'opencode v2.2.7\n');
  expect(data.settings.values).toEqual({ token_path: secretAt('settings-key') });
  expect(data.mcpServers).toEqual({ db: { type: 'local', token_path: secretAt('mcp-key') } });
});

test('antigravity fingerprints the home paths of its settings and MCP servers in their ~/ form', async () => {
  const dir = home();
  writeHome(dir, {
    '.gemini/antigravity-cli/settings.json': JSON.stringify({
      token_path: join(dir, 'settings-key'),
    }),
    '.gemini/config/mcp_config.json': JSON.stringify({
      mcpServers: { db: { command: 'db', token_path: join(dir, 'mcp-key') } },
    }),
  });
  const data = await captured(antigravity, dir, 'agy 1.0.0\n');
  expect(data.settings.values).toEqual({ token_path: secretAt('settings-key') });
  expect(data.mcpServers).toEqual({ db: { command: 'db', token_path: secretAt('mcp-key') } });
});

test("claude fingerprints the home path of an MCP server's secret in its ~/ form", async () => {
  const dir = home();
  writeHome(dir, {
    '.claude/settings.json': '{}',
    '.claude.json': JSON.stringify({ mcpServers: { db: { token_path: join(dir, 'mcp-key') } } }),
  });
  const data = await captured(claude, dir, '2.1.0 (Claude Code)\n');
  expect(data.mcpServers).toEqual({ db: { token_path: secretAt('mcp-key') } });
});

test('a harness that has never run is absent, and says when the host file expects it', async () => {
  const [outcome] = await capture([harnessProvider(codex)], context(home(), {}, ['codex']));
  expect(outcome).toEqual({
    provider: 'harness.codex',
    status: 'absent',
    summary: 'Codex has not run here, but the host file lists it',
  });
});

test('a provider that throws is reported as failed and the rest still run', async () => {
  const outcomes = await capture(
    [
      {
        id: 'broken',
        description: '',
        appliesTo: () => true,
        capture: () => Promise.reject(new Error('boom')),
      },
      shell,
    ],
    context(home()),
  );
  expect(outcomes.map((o) => o.status)).toEqual(['failed', 'captured']);
});

test('git config listings keep every value of a repeated key, and a bare key reads as empty', () => {
  expect(
    parseGitConfig(
      'user.name\nExample\0credential.x.helper\n\0credential.x.helper\n!gh auth\0core.bare\0',
    ),
  ).toEqual({
    'user.name': ['Example'],
    'credential.x.helper': ['', '!gh auth'],
    'core.bare': [''],
  });
});

test('git with no global config file captures an empty config', async () => {
  const [outcome] = await capture(
    [git],
    context(home(), {
      git: (args) =>
        args[0] === '--version'
          ? ok('git version 2.50.0\n')
          : { code: 128, stdout: '', stderr: 'fatal' },
    }),
  );
  expect(outcome).toMatchObject({ status: 'captured', data: { version: '2.50.0', values: {} } });
});

test('files reads only the paths the controller names', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config', 'tmux'), { recursive: true });
  writeFileSync(join(dir, '.config', 'tmux', 'tmux.conf'), 'set -g mouse on\n');
  writeFileSync(join(dir, '.unrelated'), 'x');
  const [outcome] = await capture([files], {
    ...context(dir),
    files: ['~/.config/tmux/tmux.conf', '~/.config/starship.toml'],
  });
  const data = (outcome as { data: { files: { path: string; exists: boolean }[] } }).data;
  expect(data.files.map((f) => [f.path, f.exists])).toEqual([
    ['~/.config/tmux/tmux.conf', true],
    ['~/.config/starship.toml', false],
  ]);
});

type CapturedEntry = {
  path: string;
  exists: boolean;
  type?: string;
  linkTarget?: string;
  size?: number;
  sha256?: string;
  content?: string;
};

/** What the files provider records for `paths`, read through `ctx`. */
async function filesCaptured(ctx: CaptureContext, paths: string[]): Promise<CapturedEntry[]> {
  const [outcome] = await capture([files], { ...ctx, files: paths });
  if (outcome?.status !== 'captured') {
    throw new Error(`the files provider did not capture: ${JSON.stringify(outcome)}`);
  }
  return (outcome.data as { files: CapturedEntry[] }).files;
}

test('files records a link at a declared path as a link, and does not follow it', async () => {
  const dir = home();
  writeFileSync(join(dir, 'real.conf'), 'secret=1\n');
  symlinkSync('real.conf', join(dir, 'link.conf'));
  const [entry] = await filesCaptured(context(dir), ['~/link.conf']);
  expect(entry).toEqual({
    path: '~/link.conf',
    exists: true,
    type: 'symlink',
    linkTarget: 'real.conf',
  });
});

test('files records a folder at a declared path as a folder, not as missing', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config', 'x.conf'), { recursive: true });
  const [entry] = await filesCaptured(context(dir), ['~/.config/x.conf']);
  expect(entry).toEqual({ path: '~/.config/x.conf', exists: true, type: 'directory' });
});

test('files records a file over the bound as present with its size and no content', async () => {
  const dir = home();
  writeFileSync(join(dir, 'big.log'), Buffer.alloc(maxFileBytes + 1, 0x61));
  writeFileSync(join(dir, 'exact.log'), Buffer.alloc(maxFileBytes, 0x61));
  const [big, exact] = await filesCaptured(context(dir), ['~/big.log', '~/exact.log']);
  expect(big).toEqual({ path: '~/big.log', exists: true, size: maxFileBytes + 1 });
  expect(exact?.size).toBe(maxFileBytes);
  expect(exact?.content).toHaveLength(maxFileBytes);
});

test('files holds no more than a total budget of content across the files it reads', async () => {
  const dir = home();
  const paths: string[] = [];
  const each = maxFileBytes;
  const count = Math.floor(maxTotalBytes / each) + 2;
  for (let i = 0; i < count; i += 1) {
    writeFileSync(join(dir, `f${i}`), Buffer.alloc(each, 0x61));
    paths.push(`~/f${i}`);
  }
  const entries = await filesCaptured(context(dir), paths);
  const held = entries.reduce(
    (sum, entry) =>
      sum + (entry.content === undefined ? 0 : Buffer.byteLength(JSON.stringify(entry.content))),
    0,
  );
  expect(held).toBeLessThanOrEqual(maxTotalBytes);
  expect(entries.at(-1)).toEqual({ path: `~/f${count - 1}`, exists: true, size: each });
});

test('files reads only through the executor, so a scratch home differing from the host home is the only tree it sees', async () => {
  const hostHome = home();
  const executorHome = home();
  writeFileSync(join(hostHome, '.zshrc'), 'from the host home\n');
  writeFileSync(join(executorHome, '.zshrc'), 'from the executor home\n');
  const ctx = { ...context(hostHome), executor: scriptedExecutor(executorHome) };
  const [entry] = await filesCaptured(ctx, ['~/.zshrc']);
  expect(entry?.content).toBe('from the executor home\n');
});

test('files refuses a declared path that holds a .. part, without reading', async () => {
  const dir = home();
  const outside = home();
  writeFileSync(join(outside, 'secret'), 'x');
  const ctx = context(dir);
  const [outcome] = await capture([files], { ...ctx, files: ['~/../secret'] });
  expect(outcome).toMatchObject({ status: 'failed' });
});

test('OpenCode reports mcp.servers as MCP servers and the rest of opencode.json as settings', async () => {
  const dir = home();
  mkdirSync(join(dir, '.config', 'opencode'), { recursive: true });
  writeFileSync(
    join(dir, '.config', 'opencode', 'opencode.json'),
    JSON.stringify({
      $schema: 's',
      theme: 'dark',
      mcp: { servers: { db: { type: 'local', command: ['db'] } } },
    }),
  );
  const [outcome] = await capture(
    [harnessProvider(opencode)],
    context(dir, { opencode: () => ok('opencode v2.2.7\n') }, ['opencode']),
  );
  expect(outcome).toMatchObject({
    status: 'captured',
    data: {
      version: 'opencode v2.2.7',
      settings: { values: { $schema: 's', theme: 'dark' } },
      mcpServers: { db: { type: 'local', command: ['db'] } },
    },
  });
});

test('workspaces records which are T3 Code projects when the host has t3, and null for each when it does not', async () => {
  const dir = home();
  for (const name of ['api', 'web']) {
    mkdirSync(join(dir, 'workspaces', name), { recursive: true });
  }
  const read = async (programs: Programs) => {
    const [outcome] = await capture([workspaces], context(dir, programs));
    return (
      outcome as {
        data: { t3: string | null; workspaces: { name: string; t3Project: boolean | null }[] };
      }
    ).data;
  };
  expect((await read({})).workspaces.map((w) => w.t3Project)).toEqual([null, null]);

  mkdirSync(join(dir, '.t3', 'bin'), { recursive: true });
  writeFileSync(join(dir, '.t3', 'bin', 't3'), '');
  const t3 = (args: readonly string[]): RunResult =>
    args.at(-2)?.endsWith('api')
      ? ok('[]')
      : { code: 1, stdout: '', stderr: `No T3 Code project matches '${args.at(-2)}'.` };
  const data = await read({ [join(dir, '.t3', 'bin', 't3')]: t3 });
  expect(data.t3).toBe('~/.t3/bin/t3');
  expect(data.workspaces.map((w) => [w.name, w.t3Project])).toEqual([
    ['api', true],
    ['web', false],
  ]);
});

test('workspaces fails with the path error when the workspace root has a .. part', async () => {
  const dir = join(home(), 'node', 'home');
  mkdirSync(join(dir, 'workspaces/api'), { recursive: true });
  const [outcome] = await capture([workspaces], {
    ...context(dir),
    workspaceRoot: '~/other/../workspaces',
  });
  expect(outcome?.status).toBe('failed');
  expect((outcome as { summary: string }).summary).toMatch(/^EINVAL: .* has a \.\. part$/);
});

test("handspike records its binary's hash and its mode with the setuid, setgid, and sticky bits", async () => {
  const dir = home();
  const target = join(dir, '.local', 'bin', 'handspike');
  expect(await handspike.capture(context(dir))).toMatchObject({ data: { exists: false } });
  mkdirSync(join(dir, '.local', 'bin'), { recursive: true });
  writeFileSync(target, 'binary-v1');
  chmodSync(target, 0o4755);
  expect(await handspike.capture(context(dir))).toMatchObject({
    data: { exists: true, sha256: sha256('binary-v1'), mode: 0o4755 },
  });
});

test('handspike records a link or a folder at its binary path as there, with no hash to match', async () => {
  const linked = home();
  mkdirSync(join(linked, '.local', 'bin'), { recursive: true });
  writeFileSync(join(linked, 'build'), 'binary-v1', { mode: 0o755 });
  symlinkSync(join(linked, 'build'), join(linked, '.local', 'bin', 'handspike'));
  expect(await handspike.capture(context(linked))).toMatchObject({ data: { exists: true } });
  expect(await handspike.capture(context(linked))).not.toMatchObject({
    data: { sha256: sha256('binary-v1') },
  });
  const folder = home();
  mkdirSync(join(folder, '.local', 'bin', 'handspike'), { recursive: true });
  expect(await handspike.capture(context(folder))).toMatchObject({ data: { exists: true } });
});

test('a harness config that does not parse fails its capture without quoting the file', async () => {
  for (const [adapter, folder, name] of [
    [codex, '.codex', 'codex'],
    [grok, '.grok', 'grok'],
  ] as const) {
    const dir = home();
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(
      join(dir, folder, 'config.toml'),
      'API_TOKEN = "example-live-secret-42"\nthis line is not toml\n',
    );
    const [outcome] = await capture([harnessProvider(adapter)], context(dir, {}, [name]));
    expect(outcome?.status, name).toBe('failed');
    expect(outcome?.summary, name).toContain(`~/${folder}/config.toml`);
    expect(JSON.stringify(outcome), name).not.toContain('example-live-secret-42');
  }
});

test('a JSON file that does not parse fails its capture without quoting the file', async () => {
  // An unquoted value is what a JSON parser names in its message.
  const broken = '{"env": {"API_TOKEN": example_live_secret_42}}';
  for (const [provider, path, name] of [
    [harnessProvider(claude), '.claude/settings.json', 'claude'],
    [harnessProvider(antigravity), '.gemini/config/mcp_config.json', 'antigravity'],
    [skillsProvider, '.agents/.skill-lock.json', undefined],
  ] as const) {
    const dir = home();
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), broken);
    const [outcome] = await capture([provider], context(dir, {}, name === undefined ? [] : [name]));
    expect(outcome?.status, path).toBe('failed');
    expect(outcome?.summary, path).toContain('is not valid JSON');
    expect(JSON.stringify(outcome), path).not.toContain('example_live_secret_42');
  }
});

test('a linked skill is recorded by where the link leads on disk, when a folder on the way is a link', async () => {
  // The skills CLI writes a link's text relative to the real folder, not to the path it was given.
  const dir = home();
  mkdirSync(join(dir, '.agents', 'skills', 'foo'), { recursive: true });
  writeFileSync(join(dir, '.agents', 'skills', 'foo', 'SKILL.md'), 'foo\n');
  mkdirSync(join(dir, 'dotfiles', 'claude', 'skills'), { recursive: true });
  symlinkSync(join(dir, 'dotfiles', 'claude'), join(dir, '.claude'));
  symlinkSync('../../../.agents/skills/foo', join(dir, 'dotfiles', 'claude', 'skills', 'foo'));
  const [outcome] = await capture(
    [harnessProvider(claude)],
    context(dir, { claude: () => ok('2.1.0 (Claude Code)\n') }, ['claude']),
  );
  const found =
    outcome?.status === 'captured' ? (outcome.data as { skills: CapturedSkill[] }).skills : [];
  expect(found.map((s) => [s.name, s.linkTo])).toEqual([['foo', '~/.agents/skills/foo']]);
});
