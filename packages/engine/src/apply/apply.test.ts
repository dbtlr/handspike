import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { RunResult } from '../capture/types.js';
import { createBackup } from '../executor/backup.js';
import { commandEnv } from '../executor/env.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { ScriptedProgram } from '../executor/scripted.js';
import { SKILL_MARKER } from '../harness/adapter.js';
import { mergeOperations } from './ops.js';
import { applyOperation, applyOperations } from './run.js';
import type { ApplyContext } from './run.js';

function context(
  home: string,
  programs: Record<string, ScriptedProgram> = {},
): ApplyContext & { calls: string[][] } {
  const executor = scriptedExecutor(home, programs);
  return {
    calls: executor.calls,
    executor,
    backupDir: join(home, 'backups'),
    starting: async () => {},
  };
}

const ok: RunResult = { code: 0, stdout: '', stderr: '' };
const home = () => mkdtempSync(join(tmpdir(), 'handspike-apply-'));

/** A home two folders below a fresh temporary folder, so a `..` in a test lands inside it. */
function nodeHome(): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'handspike-apply-')), 'node', 'home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Every entry under `root`, relative, with a link's target and a file's content. */
function tree(root: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    const at = rel === '' ? root : join(root, rel);
    const info = lstatSync(at);
    if (info.isSymbolicLink()) {
      out.push(`${rel} -> ${readlinkSync(at)}`);
    } else if (info.isDirectory()) {
      out.push(`${rel}/`);
      for (const name of readdirSync(at).toSorted()) {
        walk(rel === '' ? name : `${rel}/${name}`);
      }
    } else {
      out.push(`${rel} = ${readFileSync(at, 'utf8')}`);
    }
  };
  walk('');
  return out;
}

const base64 = (text: string) => Buffer.from(text).toString('base64');

test('operations merge batches and run files first, then tools, then packages, then apps', () => {
  const ops = mergeOperations([
    { kind: 'brew-cask', cask: 'ghostty', adopt: true },
    { kind: 'mise-install', tools: ['codex'] },
    { kind: 'write-file', path: '~/.zshrc', content: 'x', expectSha256: null },
    { kind: 'mise-install', tools: ['node', 'codex'] },
  ]);
  expect(ops).toEqual([
    { kind: 'write-file', path: '~/.zshrc', content: 'x', expectSha256: null },
    { kind: 'mise-install', tools: ['codex', 'node'] },
    { kind: 'brew-cask', cask: 'ghostty', adopt: true },
  ]);
});

test('a write replaces the file and backs up the old one', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'old\n');
  const ctx = context(dir, { zsh: () => ok });
  const [result] = await applyOperations(ctx, [
    {
      kind: 'write-file',
      path: '~/.zshrc',
      content: 'new\n',
      expectSha256: sha256('old\n'),
      check: 'zsh',
    },
  ]);
  expect(result?.status).toBe('done');
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(dir, 'backups', 'home', '.zshrc'), 'utf8')).toBe('old\n');
  expect(ctx.calls).toEqual([['zsh', '-n']]);
});

test('a file changed since the plan is skipped and left alone', async () => {
  const dir = home();
  writeFileSync(join(dir, '.zshrc'), 'edited meanwhile\n');
  const [result] = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/.zshrc', content: 'new\n', expectSha256: sha256('old\n') },
  ]);
  expect(result).toMatchObject({ status: 'skipped' });
  expect(readFileSync(join(dir, '.zshrc'), 'utf8')).toBe('edited meanwhile\n');
});

test('a shell file that fails its syntax check is not written', async () => {
  const dir = home();
  const [result] = await applyOperations(
    context(dir, { bash: () => ({ code: 2, stdout: '', stderr: 'syntax error near fi' }) }),
    [
      {
        kind: 'write-file',
        path: '~/.bashrc',
        content: 'if then fi',
        expectSha256: null,
        check: 'bash',
      },
    ],
  );
  expect(result).toMatchObject({ status: 'failed' });
  expect(result?.detail).toContain('syntax error near fi');
  expect(existsSync(join(dir, '.bashrc'))).toBe(false);
});

test('a failed adopt says the app was left alone, and later operations still run', async () => {
  const ctx = context(home(), {
    brew: (args) =>
      args.includes('claude')
        ? { code: 1, stdout: '', stderr: 'Error: It seems there is already an App' }
        : ok,
  });
  const results = await applyOperations(ctx, [
    { kind: 'brew-cask', cask: 'claude', adopt: true },
    { kind: 'brew-cask', cask: 'ghostty', adopt: true },
  ]);
  expect(results.map((r) => r.status)).toEqual(['failed', 'done']);
  expect(results[0]?.detail).toContain('left as it is');
});

test('a brew tap passes its url after the name', async () => {
  const seen: (readonly string[])[] = [];
  const ctx = context(home());
  ctx.executor.run = async (command, args) => {
    seen.push([command, ...args]);
    return ok;
  };
  await applyOperations(ctx, [
    { kind: 'brew-tap', tap: 'me/tools', url: 'https://example.com/tools.git' },
    { kind: 'brew-tap', tap: 'me/plain' },
  ]);
  expect(seen).toEqual([
    ['brew', 'tap', 'me/tools', 'https://example.com/tools.git'],
    ['brew', 'tap', 'me/plain'],
  ]);
});

test('a failure reports the error line, not the rollback after it', async () => {
  const ctx = context(home(), {
    brew: () => ({
      code: 1,
      stdout: '==> Installing\n',
      stderr: 'Error: permission denied @ apply2files\n==> Purging files\n==> Done\n',
    }),
  });
  const [result] = await applyOperations(ctx, [{ kind: 'brew-cask', cask: 'x', adopt: false }]);
  expect(result?.detail).toBe('Error: permission denied @ apply2files');
});

test('skills add runs the managed CLI through mise with telemetry off', async () => {
  const seen: { args: readonly string[]; env?: Record<string, string> | undefined }[] = [];
  const ctx = context(home());
  ctx.executor.run = async (command, args, options) => {
    seen.push({ args: [command, ...args], env: options?.env });
    return ok;
  };
  const [result] = await applyOperations(ctx, [
    { kind: 'skills-add', source: 'a/b', skill: 'grilling', agents: ['claude-code', 'codex'] },
  ]);
  expect(result?.status).toBe('done');
  expect(seen[0]?.args).toEqual([
    'mise',
    'exec',
    '--',
    'skills',
    'add',
    'a/b',
    '--skill',
    'grilling',
    '-g',
    '-a',
    'claude-code',
    '-a',
    'codex',
    '-y',
  ]);
  expect(seen[0]?.env).toEqual({ DISABLE_TELEMETRY: '1', DO_NOT_TRACK: '1' });
});

test('settings merge sets declared keys and keeps every other key, in JSON and TOML', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(
    join(dir, '.claude/settings.json'),
    JSON.stringify({ theme: 'light', model: 'x', env: { A: '1' } }),
  );
  writeFileSync(join(dir, 'config.toml'), 'notify = ["x"]\n\n[desktop]\nmode = "a"\n');
  const results = await applyOperations(
    context(dir),
    mergeOperations([
      {
        kind: 'merge-settings',
        path: '~/.claude/settings.json',
        format: 'json',
        set: [{ key: ['theme'], value: 'dark' }],
      },
      {
        kind: 'merge-settings',
        path: '~/.claude/settings.json',
        format: 'json',
        set: [{ key: ['env', 'B'], value: '2' }],
      },
      {
        kind: 'merge-settings',
        path: '~/config.toml',
        format: 'toml',
        set: [{ key: ['model'], value: 'gpt' }],
      },
    ]),
  );
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(JSON.parse(readFileSync(join(dir, '.claude/settings.json'), 'utf8'))).toEqual({
    theme: 'dark',
    model: 'x',
    env: { A: '1', B: '2' },
  });
  const toml = readFileSync(join(dir, 'config.toml'), 'utf8');
  expect(toml).toContain('model = "gpt"');
  expect(toml).toContain('mode = "a"');
  expect(existsSync(join(dir, 'backups/home/.claude/settings.json'))).toBe(true);
});

test('an operation whose path has a .. part fails with the path error, and nothing is written, staged, cloned, or run', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'a/Sk'), { recursive: true });
  mkdirSync(join(dir, 'deep/inner'), { recursive: true });
  writeFileSync(join(dir, 'a/Sk/precious.md'), 'precious');
  writeFileSync(join(dir, 'deep/mise.toml'), '[tools]\n');
  symlinkSync('../deep/inner', join(dir, 'a/L'));
  const before = tree(dir);
  const ctx = context(dir, { git: () => ok, mise: () => ok });
  const files = { 'SKILL.md': base64('new') };
  const results = await applyOperations(ctx, [
    { kind: 'install-skill', name: 'Sk', dir: `${dir}/a/L/../Sk`, files },
    { kind: 'install-skill', name: 'Sk', dir: '~/a/L/../Sk', files },
    { kind: 'write-file', path: '~/a/L/../f', content: 'x', expectSha256: null },
    { kind: 'write-file', path: `${dir}/a/L/../f`, content: 'x', expectSha256: null },
    { kind: 'mise-trust', dir: '~/a/L/..' },
    { kind: 'git-clone', remote: 'r/x', dir: `${dir}/a/L/../repo`, branch: null, trust: true },
    { kind: 'git-clone', remote: 'r/x', dir: '~/a/L/../repo', branch: null, trust: true },
  ]);
  for (const result of results) {
    expect(result.status).toBe('failed');
    expect(result.detail).toMatch(/^EINVAL: .* has a \.\. part$/);
  }
  expect(ctx.calls).toEqual([]);
  expect(tree(dir)).toEqual(before);
});

test.each(['../../.zshrc', 'nested/../f', '', '.', '/abs'])(
  'install-skill with a file named %j fails, writes nothing, and leaves no staging folder',
  async (name) => {
    const dir = nodeHome();
    mkdirSync(join(dir, 'skills/Sk'), { recursive: true });
    writeFileSync(join(dir, 'skills/Sk/old.md'), 'old');
    writeFileSync(join(dir, '.zshrc'), 'precious');
    const before = tree(dir);
    const [result] = await applyOperations(context(dir), [
      {
        kind: 'install-skill',
        name: 'Sk',
        dir: '~/skills/Sk',
        files: { 'SKILL.md': base64('new'), [name]: base64('clobbered') },
      },
    ]);
    expect(result?.status).toBe('failed');
    expect(result?.detail).toMatch(/^EINVAL: /);
    expect(tree(dir)).toEqual(before);
  },
);

test('install-skill checks every file name before it backs up or writes anything', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/Sk'), { recursive: true });
  writeFileSync(join(dir, 'skills/Sk/old.md'), 'old');
  const ctx = context(dir);
  const writes: string[] = [];
  const { writeFile } = ctx.executor;
  ctx.executor = {
    ...ctx.executor,
    writeFile: async (path, content, mode) => {
      writes.push(path);
      return writeFile(path, content, mode);
    },
  };
  const [result] = await applyOperations(ctx, [
    {
      kind: 'install-skill',
      name: 'Sk',
      dir: '~/skills/Sk',
      files: { 'SKILL.md': base64('new'), '../bad': base64('bad') },
    },
  ]);
  expect(result?.status).toBe('failed');
  expect(writes).toEqual([]);
  expect(existsSync(join(dir, 'backups'))).toBe(false);
});

test('install-skill whose files cannot all be written leaves no staging folder', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/Sk'), { recursive: true });
  writeFileSync(join(dir, 'skills/Sk/old.md'), 'old');
  const [result] = await applyOperations(context(dir), [
    {
      kind: 'install-skill',
      name: 'Sk',
      dir: '~/skills/Sk',
      // `a` is written as a file, so `a/b` cannot be written under it.
      files: { a: base64('a'), 'a/b': base64('b') },
    },
  ]);
  expect(result?.status).toBe('failed');
  expect(readdirSync(join(dir, 'skills'))).toEqual(['Sk']);
  expect(readFileSync(join(dir, 'skills/Sk/old.md'), 'utf8')).toBe('old');
});

test('install-skill on a path with a trailing slash works as without it, replacing a link and leaving what it points at', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/real'), { recursive: true });
  writeFileSync(join(dir, 'skills/real/SKILL.md'), 'old');
  symlinkSync('real', join(dir, 'skills/link'));
  mkdirSync(join(dir, 'skills/Sk'));
  writeFileSync(join(dir, 'skills/Sk/SKILL.md'), 'old');
  const files = { 'SKILL.md': base64('new') };
  const results = await applyOperations(context(dir), [
    { kind: 'install-skill', name: 'link', dir: '~/skills/link/', files },
    { kind: 'install-skill', name: 'Sk', dir: '~/skills/Sk/', files },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readdirSync(join(dir, 'skills')).toSorted()).toEqual(['Sk', 'link', 'real']);
  expect(lstatSync(join(dir, 'skills/link')).isDirectory()).toBe(true);
  expect(readFileSync(join(dir, 'skills/link/SKILL.md'), 'utf8')).toBe('new');
  expect(readFileSync(join(dir, 'skills/Sk/SKILL.md'), 'utf8')).toBe('new');
  expect(tree(join(dir, 'skills/real'))).toEqual(['/', 'SKILL.md = old']);
  expect(lstatSync(join(dir, 'backups/home/skills/link')).isSymbolicLink()).toBe(true);
});

test('install-skill on a link to its own folder, written with a trailing slash, replaces only the link', async () => {
  const dir = nodeHome();
  mkdirSync(join(dir, 'skills/other'), { recursive: true });
  writeFileSync(join(dir, 'skills/other/SKILL.md'), 'precious');
  writeFileSync(join(dir, 'skills/notes.md'), 'precious too');
  symlinkSync('.', join(dir, 'skills/loop'));
  const [result] = await applyOperations(context(dir), [
    {
      kind: 'install-skill',
      name: 'loop',
      dir: '~/skills/loop/',
      files: { 'SKILL.md': base64('new') },
    },
  ]);
  expect(result?.status).toBe('done');
  expect(readdirSync(join(dir, 'skills')).toSorted()).toEqual(['loop', 'notes.md', 'other']);
  expect(lstatSync(join(dir, 'skills/loop')).isDirectory()).toBe(true);
  expect(readdirSync(join(dir, 'skills/loop')).toSorted()).toEqual(
    [SKILL_MARKER, 'SKILL.md'].toSorted(),
  );
  expect(readFileSync(join(dir, 'skills/notes.md'), 'utf8')).toBe('precious too');
  expect(tree(join(dir, 'skills/other'))).toEqual(['/', 'SKILL.md = precious']);
});

test('write-file backs up a file its check program created before replacing it', async () => {
  const dir = nodeHome();
  const ctx = context(dir, {
    zsh: () => {
      writeFileSync(join(dir, 'g'), 'written meanwhile');
      return ok;
    },
  });
  const [result] = await applyOperations(ctx, [
    { kind: 'write-file', path: '~/g', content: 'planned', expectSha256: null, check: 'zsh' },
  ]);
  expect(result?.status).toBe('done');
  expect(result?.detail).toContain('backup in ~/backups/home/g');
  expect(readFileSync(join(dir, 'g'), 'utf8')).toBe('planned');
  expect(readFileSync(join(dir, 'backups/home/g'), 'utf8')).toBe('written meanwhile');
});

test('a T3 Code program given as a bare name reaches run as given', async () => {
  const dir = nodeHome();
  const ctx = context(dir, { t3: () => ok });
  const [result] = await applyOperations(ctx, [
    { kind: 't3-project-add', program: 't3', dir: '~/code/api', title: 'api' },
  ]);
  expect(result?.status).toBe('done');
  expect(ctx.calls).toEqual([['t3', 'project', 'add', join(dir, 'code/api'), '--title', 'api']]);
});

test('install-skill replaces the folder with the repo copy and backs up the old one', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude/skills/deploy'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/deploy/old.md'), 'old');
  const [result] = await applyOperations(context(dir), [
    {
      kind: 'install-skill',
      name: 'deploy',
      dir: '~/.claude/skills/deploy',
      files: {
        'SKILL.md': Buffer.from('new').toString('base64'),
        'refs/a.md': Buffer.from('a').toString('base64'),
      },
    },
  ]);
  expect(result?.status).toBe('done');
  expect(readFileSync(join(dir, '.claude/skills/deploy/SKILL.md'), 'utf8')).toBe('new');
  expect(readFileSync(join(dir, '.claude/skills/deploy/refs/a.md'), 'utf8')).toBe('a');
  expect(existsSync(join(dir, '.claude/skills/deploy/old.md'))).toBe(false);
  expect(existsSync(join(dir, `.claude/skills/deploy/${SKILL_MARKER}`))).toBe(true);
  expect(readFileSync(join(dir, 'backups/home/.claude/skills/deploy/old.md'), 'utf8')).toBe('old');
});

test('remove-skill backs up the folder and deletes it', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude/skills/gone'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/gone/SKILL.md'), 'old');
  const [result] = await applyOperations(context(dir), [
    { kind: 'remove-skill', name: 'gone', dir: '~/.claude/skills/gone' },
  ]);
  expect(result?.status).toBe('done');
  expect(existsSync(join(dir, '.claude/skills/gone'))).toBe(false);
  expect(readFileSync(join(dir, 'backups/home/.claude/skills/gone/SKILL.md'), 'utf8')).toBe('old');
});

test('every command runs with ~/.local/bin first on PATH, once, keeping the rest', () => {
  expect(
    commandEnv({ PATH: '/usr/bin:/h/.local/bin:/bin', HOME: '/h', GONE: undefined }, '/h', {
      X: '1',
    }),
  ).toEqual({
    PATH: '/h/.local/bin:/usr/bin:/bin',
    HOME: '/h',
    X: '1',
  });
});

test('a clone with a mise config is trusted and its tools installed; one without is just cloned', async () => {
  const dir = home();
  const ctx = context(dir, {
    git: (args) => {
      const target = args.at(-1) ?? '';
      mkdirSync(target, { recursive: true });
      if (target.endsWith('api')) {
        writeFileSync(join(target, 'mise.toml'), '[tools]\nnode = "22"\n');
      }
      return ok;
    },
    mise: () => ok,
  });
  const results = await applyOperations(ctx, [
    { kind: 'git-clone', remote: 'r/api', dir: '~/code/api', branch: 'main', trust: true },
    { kind: 'git-clone', remote: 'r/web', dir: '~/code/web', branch: null, trust: true },
  ]);
  expect(results.map((r) => r.detail)).toEqual([
    'cloned, trusted, and installed its mise tools',
    '',
  ]);
  expect(ctx.calls).toEqual([
    ['git', 'clone', '--branch', 'main', 'r/api', join(dir, 'code/api')],
    ['mise', 'trust', '--yes'],
    ['mise', 'install'],
    ['git', 'clone', 'r/web', join(dir, 'code/web')],
  ]);
});

test('git-config backs up ~/.gitconfig once, then sets each key with git', async () => {
  const dir = home();
  writeFileSync(join(dir, '.gitconfig'), '[user]\n\tname = Example\n');
  const ctx = context(dir, { git: () => ok });
  const [result] = await applyOperations(ctx, [
    {
      kind: 'git-config',
      set: [
        { key: 'init.defaultbranch', value: 'main' },
        { key: 'alias.st', value: 'status' },
      ],
    },
  ]);
  expect(result?.status).toBe('done');
  expect(ctx.calls).toEqual([
    ['git', 'config', '--global', '--replace-all', 'init.defaultbranch', 'main'],
    ['git', 'config', '--global', '--replace-all', 'alias.st', 'status'],
  ]);
  expect(readFileSync(join(dir, 'backups', 'home', '.gitconfig'), 'utf8')).toContain(
    'name = Example',
  );
});

test('git-config that creates ~/.gitconfig records it as absent before the apply', async () => {
  const dir = nodeHome();
  const executor = scriptedExecutor(dir, {
    git: () => {
      writeFileSync(join(dir, '.gitconfig'), '[alias]\n\tst = status\n');
      return ok;
    },
  });
  const backup = createBackup(executor, join(dir, 'backups'));
  const result = await applyOperation(
    { executor, backup },
    {
      kind: 'git-config',
      set: [{ key: 'alias.st', value: 'status' }],
    },
  );
  expect(result.status).toBe('done');
  expect(await backup.backup('~/.gitconfig')).toBeNull();
});

test('a settings value under the home folder is written as an absolute path, at any depth', async () => {
  const dir = home();
  const results = await applyOperations(context(dir), [
    {
      kind: 'merge-settings',
      path: '~/config.toml',
      format: 'toml',
      set: [{ key: ['desktop', 'git-worktree-root'], value: '~/.worktrees' }],
    },
    {
      kind: 'merge-settings',
      path: '~/s.json',
      format: 'json',
      set: [{ key: ['hooks'], value: [{ command: '~/.local/bin/h create', note: 'a ~/b' }] }],
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readFileSync(join(dir, 'config.toml'), 'utf8')).toContain(
    `git-worktree-root = "${dir}/.worktrees"`,
  );
  expect(JSON.parse(readFileSync(join(dir, 's.json'), 'utf8'))).toEqual({
    hooks: [{ command: `${dir}/.local/bin/h create`, note: 'a ~/b' }],
  });
});

test('a write with a mode sets it, on a new file and on an existing one', async () => {
  const dir = home();
  writeFileSync(join(dir, 'old'), 'x');
  const results = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/new', content: 'y', expectSha256: null, mode: 0o755 },
    { kind: 'write-file', path: '~/old', content: 'x', expectSha256: sha256('x'), mode: 0o755 },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(statSync(join(dir, 'new')).mode & 0o777).toBe(0o755);
  expect(statSync(join(dir, 'old')).mode & 0o777).toBe(0o755);
});

test('a harness CLI argument under the home folder is passed as an absolute path', async () => {
  const dir = home();
  const ctx = context(dir, { claude: () => ok });
  await applyOperations(ctx, [
    {
      kind: 'harness-cli',
      program: 'claude',
      launcher: [],
      args: ['plugin', 'marketplace', 'add', '~/.local/share/m', '--scope', 'user'],
    },
  ]);
  expect(ctx.calls).toEqual([
    ['claude', 'plugin', 'marketplace', 'add', `${dir}/.local/share/m`, '--scope', 'user'],
  ]);
});

test('install-file copies a build into place with its mode, and skips a source that changed since the plan', async () => {
  const dir = home();
  writeFileSync(join(dir, 'build'), 'v1');
  const ok1 = await applyOperations(context(dir), [
    {
      kind: 'install-file',
      path: '~/.local/bin/handspike',
      source: join(dir, 'build'),
      sha256: sha256('v1'),
      mode: 0o755,
    },
  ]);
  expect(ok1[0]?.status).toBe('done');
  expect(readFileSync(join(dir, '.local/bin/handspike'), 'utf8')).toBe('v1');
  expect(statSync(join(dir, '.local/bin/handspike')).mode & 0o777).toBe(0o755);
  const stale = await applyOperations(context(dir), [
    {
      kind: 'install-file',
      path: '~/.local/bin/handspike',
      source: join(dir, 'build'),
      sha256: sha256('other'),
      mode: 0o755,
    },
  ]);
  expect(stale[0]?.status).toBe('skipped');
});

test('a workspace is added to T3 Code with its own CLI, titled by its name', async () => {
  const dir = home();
  const t3 = join(dir, '.t3/bin/t3');
  const ctx = context(dir, { [t3]: () => ok });
  const results = await applyOperations(ctx, [
    { kind: 't3-project-add', program: '~/.t3/bin/t3', dir: '~/code/api', title: 'api' },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done']);
  expect(ctx.calls).toEqual([[t3, 'project', 'add', join(dir, 'code/api'), '--title', 'api']]);
});

test('write-file and merge-settings keep the mode of the file they replace', async () => {
  const dir = home();
  writeFileSync(join(dir, 'secret'), 'old');
  chmodSync(join(dir, 'secret'), 0o600);
  writeFileSync(join(dir, 's.json'), '{}');
  chmodSync(join(dir, 's.json'), 0o600);
  const results = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/secret', content: 'new', expectSha256: sha256('old') },
    { kind: 'merge-settings', path: '~/s.json', format: 'json', set: [{ key: ['a'], value: 1 }] },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(statSync(join(dir, 'secret')).mode & 0o777).toBe(0o600);
  expect(statSync(join(dir, 's.json')).mode & 0o777).toBe(0o600);
});

test('a file replaced through a link keeps the mode of the file the link points at', async () => {
  const dir = home();
  mkdirSync(join(dir, 'real'));
  writeFileSync(join(dir, 'real/secret'), 'old');
  chmodSync(join(dir, 'real/secret'), 0o600);
  writeFileSync(join(dir, 'real/s.json'), '{"token":"x"}');
  chmodSync(join(dir, 'real/s.json'), 0o600);
  symlinkSync('real/secret', join(dir, 'secret'));
  mkdirSync(join(dir, 'links'));
  symlinkSync('../real/s.json', join(dir, 'links/s.json'));
  const results = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/secret', content: 'new', expectSha256: sha256('old') },
    {
      kind: 'merge-settings',
      path: '~/links/s.json',
      format: 'json',
      set: [{ key: ['a'], value: 1 }],
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  for (const path of ['secret', 'links/s.json']) {
    expect(lstatSync(join(dir, path)).isFile()).toBe(true);
    expect(lstatSync(join(dir, path)).mode & 0o777).toBe(0o600);
  }
});

test('a file replaced through a link in a linked folder keeps the mode the filesystem resolves', async () => {
  const dir = home();
  mkdirSync(join(dir, 'dotfiles/config/app'), { recursive: true });
  mkdirSync(join(dir, 'dotfiles/secrets'), { recursive: true });
  mkdirSync(join(dir, 'secrets'));
  for (const [name, content] of [
    ['token', 'old'],
    ['s.json', '{}'],
  ] as const) {
    writeFileSync(join(dir, 'dotfiles/secrets', name), content);
    chmodSync(join(dir, 'dotfiles/secrets', name), 0o600);
    // A decoy where the link's text would lead if it were resolved from where it is reached.
    writeFileSync(join(dir, 'secrets', name), content);
    chmodSync(join(dir, 'secrets', name), 0o644);
    symlinkSync(`../../secrets/${name}`, join(dir, 'dotfiles/config/app', name));
  }
  symlinkSync('dotfiles/config', join(dir, '.config'));
  const results = await applyOperations(context(dir), [
    {
      kind: 'write-file',
      path: '~/.config/app/token',
      content: 'new',
      expectSha256: sha256('old'),
    },
    {
      kind: 'merge-settings',
      path: '~/.config/app/s.json',
      format: 'json',
      set: [{ key: ['a'], value: 1 }],
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  for (const name of ['token', 's.json']) {
    expect(lstatSync(join(dir, 'dotfiles/config/app', name)).mode & 0o777).toBe(0o600);
  }
});

test('a file replaced through a link that cannot be followed is written private', async () => {
  const dir = home();
  symlinkSync('missing', join(dir, 'dangling'));
  // The link leads nowhere, so the read is stubbed to reach the step that keeps the mode.
  const ctx = context(dir);
  const { readFile } = ctx.executor;
  ctx.executor.readFile = async (path) =>
    path.endsWith('dangling') ? new TextEncoder().encode('old') : readFile(path);
  const [result] = await applyOperations(ctx, [
    { kind: 'write-file', path: '~/dangling', content: 'new', expectSha256: sha256('old') },
  ]);
  expect(result?.status).toBe('done');
  expect(lstatSync(join(dir, 'dangling')).mode & 0o777).toBe(0o600);
});

test('a folder backed up twice in one apply keeps what was there before the apply', async () => {
  const dir = home();
  mkdirSync(join(dir, '.claude/skills/deploy'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/deploy/SKILL.md'), 'before');
  const install = (content: string) =>
    ({
      kind: 'install-skill',
      name: 'deploy',
      dir: '~/.claude/skills/deploy',
      files: { 'SKILL.md': Buffer.from(content).toString('base64') },
    }) as const;
  const results = await applyOperations(context(dir), [install('one'), install('two')]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readFileSync(join(dir, '.claude/skills/deploy/SKILL.md'), 'utf8')).toBe('two');
  expect(readFileSync(join(dir, 'backups/home/.claude/skills/deploy/SKILL.md'), 'utf8')).toBe(
    'before',
  );
});

test('write-file keeps a byte order mark when it checks the file against the plan', async () => {
  const dir = home();
  writeFileSync(join(dir, 'bom.txt'), '\uFEFFold');
  const [result] = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/bom.txt', content: 'new', expectSha256: sha256('\uFEFFold') },
  ]);
  expect(result?.status).toBe('done');
});

test('install-file with a missing source fails and writes nothing', async () => {
  const dir = home();
  const [result] = await applyOperations(context(dir), [
    {
      kind: 'install-file',
      path: '~/.local/bin/handspike',
      source: join(dir, 'missing'),
      sha256: sha256('v1'),
      mode: 0o755,
    },
  ]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('does not exist');
  expect(existsSync(join(dir, '.local/bin/handspike'))).toBe(false);
});

test('a skill folder backed up after a file in it keeps every file that was there before the apply', async () => {
  const dir = home();
  mkdirSync(join(dir, 'skill'));
  writeFileSync(join(dir, 'skill/SKILL.md'), 'before');
  writeFileSync(join(dir, 'skill/notes.txt'), 'notes');
  const results = await applyOperations(context(dir), [
    {
      kind: 'write-file',
      path: '~/skill/SKILL.md',
      content: 'edited',
      expectSha256: sha256('before'),
    },
    {
      kind: 'install-skill',
      name: 'skill',
      dir: '~/skill',
      files: { 'SKILL.md': Buffer.from('new').toString('base64') },
    },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readFileSync(join(dir, 'backups/home/skill/SKILL.md'), 'utf8')).toBe('before');
  expect(readFileSync(join(dir, 'backups/home/skill/notes.txt'), 'utf8')).toBe('notes');
  expect(existsSync(join(dir, `backups/home/skill/${SKILL_MARKER}`))).toBe(false);
});

test('two writes to one linked path both land, and the backup keeps what was there first', async () => {
  const dir = home();
  writeFileSync(join(dir, 'real'), 'one');
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  const results = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/link', content: 'two', expectSha256: sha256('one') },
    { kind: 'write-file', path: '~/link', content: 'three', expectSha256: sha256('two') },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readFileSync(join(dir, 'link'), 'utf8')).toBe('three');
  expect(lstatSync(join(dir, 'backups/home/link')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, 'real'), 'utf8')).toBe('one');
});

test('a write to a symbolic link loop fails, with the error in its detail', async () => {
  const dir = home();
  symlinkSync('b', join(dir, 'a'));
  symlinkSync('a', join(dir, 'b'));
  const [result] = await applyOperations(context(dir), [
    { kind: 'write-file', path: '~/a', content: 'x', expectSha256: null },
  ]);
  expect(result?.status).toBe('failed');
  expect(result?.detail).toContain('ELOOP');
});

test('a file reached through a linked skill folder and the link itself are each backed up by their name on disk', async () => {
  const dir = home();
  mkdirSync(join(dir, 'real'));
  writeFileSync(join(dir, 'real/SKILL.md'), 'original');
  symlinkSync(join(dir, 'real'), join(dir, 'skill'));
  const results = await applyOperations(context(dir), [
    {
      kind: 'write-file',
      path: '~/skill/SKILL.md',
      content: 'edited',
      expectSha256: sha256('original'),
    },
    { kind: 'remove-skill', name: 'skill', dir: '~/skill' },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readFileSync(join(dir, 'backups/home/real/SKILL.md'), 'utf8')).toBe('original');
  expect(lstatSync(join(dir, 'backups/home/skill')).isSymbolicLink()).toBe(true);
  expect(readFileSync(join(dir, 'real/SKILL.md'), 'utf8')).toBe('edited');
});

test('a skill replaced, then removed by a path with a trailing slash, keeps its first backup', async () => {
  const dir = home();
  mkdirSync(join(dir, 's/X'), { recursive: true });
  writeFileSync(join(dir, 's/X/old.md'), 'old');
  const results = await applyOperations(context(dir), [
    {
      kind: 'install-skill',
      name: 'X',
      dir: '~/s/X',
      files: { 'SKILL.md': Buffer.from('new').toString('base64') },
    },
    { kind: 'remove-skill', name: 'X', dir: '~/s/X/' },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readdirSync(join(dir, 'backups/home/s/X'))).toEqual(['old.md']);
});

test('a folder backed up after a skill inside it keeps the skill as it was before the apply', async () => {
  const dir = home();
  mkdirSync(join(dir, 's/X'), { recursive: true });
  writeFileSync(join(dir, 's/X/old.md'), 'old');
  const results = await applyOperations(context(dir), [
    {
      kind: 'install-skill',
      name: 'X',
      dir: '~/s/X',
      files: { 'SKILL.md': Buffer.from('new').toString('base64') },
    },
    { kind: 'remove-skill', name: 's', dir: '~/s' },
  ]);
  expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  expect(readdirSync(join(dir, 'backups/home/s/X'))).toEqual(['old.md']);
});
