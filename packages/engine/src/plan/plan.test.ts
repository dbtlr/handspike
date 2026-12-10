import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import { capture } from '../capture/run.js';
import type { CaptureOutcome } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Host } from '../fleet/schema.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { brewCask, brewFormula, brewTap } from '../formulas/brew.js';
import { filesFile } from '../formulas/files.js';
import { gitConfig } from '../formulas/git.js';
import { handspikeBinary } from '../formulas/handspike.js';
import { installerTool } from '../formulas/installer.js';
import { miseDirTools, miseTrust } from '../formulas/mise-dir.js';
import { skillsCliSkill } from '../formulas/skills.js';
import { t3Project } from '../formulas/t3.js';
import { workspaceClone } from '../formulas/workspace.js';
import { compose } from '../layers/compose.js';
import { maxFileBytes, maxTotalBytes } from '../providers/files.js';
import { git as gitProvider } from '../providers/git.js';
import { plan } from './index.js';
import { renderMiseConfig } from './mise.js';
import { planRun } from './run.js';
import { renderShell } from './shell.js';

const host: Host = {
  name: 'mac',
  os: 'darwin',
  roles: [],
  access: 'admin',
  lifecycle: 'long-lived',
  harnesses: ['claude', 'codex'],
  tags: [],
  grants: [],
};

/** The home folder of the Node a test plans for. */
const nodeHome = '/home/user';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('plan');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** The operation that installs mise, which every mise.trust requires. */
const miseId = `${installerTool.name}:mise`;

const captured = (provider: string, data: unknown): [string, CaptureOutcome] => [
  provider,
  { provider, status: 'captured', summary: '', data },
];

test('shell fragments render in NN order across folders and layers, with the local hook last', async () => {
  const composed = await compose(
    repo({
      'layers/base/shell/rc/10-path.sh': 'export PATH=a',
      'layers/base/shell/zshrc/50-mise.zsh': 'eval mise',
      'layers/os-darwin/shell/zshrc/20-brew.zsh': 'eval brew',
    }),
    host,
  );
  const [zshrc, bashrc] = await renderShell(composed);
  expect(zshrc?.fragments).toEqual([
    'base/shell/rc/10-path.sh',
    'os-darwin/shell/zshrc/20-brew.zsh',
    'base/shell/zshrc/50-mise.zsh',
  ]);
  expect(
    zshrc?.content.trimEnd().endsWith('[ -f "$HOME/.zshrc.local" ] && . "$HOME/.zshrc.local"'),
  ).toBe(true);
  expect(bashrc?.path).toBe('~/.bashrc');
});

test('a host that matches its layers plans no changes', async () => {
  const dir = repo({
    'layers/base/shell/zshrc/50-mise.zsh': 'eval mise',
    'layers/base/harnesses/claude/settings.yaml': 'theme: dark\n',
  });
  const composed = await compose(dir, { ...host, harnesses: ['claude'] });
  const [zshrc] = await renderShell(composed);
  const observations = new Map([
    captured('shell', {
      files: [{ path: '~/.zshrc', exists: true, sha256: sha256(zshrc?.content ?? '') }],
    }),
    captured('harness.claude', {
      version: '2.1',
      settings: { values: { theme: 'dark' } },
      instructions: { exists: false, path: '~/.claude/CLAUDE.md' },
      skills: [],
      marketplaces: {},
      plugins: {},
      mcpServers: {},
      extras: {},
    }),
  ]);
  expect(await plan(composed, observations, ['shell', 'harness.claude'], nodeHome)).toEqual([]);
});

test('a startup file that is missing, or differs, is written by files.file, checked by its shell', async () => {
  const composed = await compose(
    repo({
      'layers/base/shell/zshrc/50-mise.zsh': 'eval mise',
      'layers/base/shell/bashrc/50-mise.sh': 'eval mise',
    }),
    host,
  );
  const [zshrc, bashrc] = await renderShell(composed);
  const observations = new Map([
    captured('shell', { files: [{ path: '~/.bashrc', exists: true, sha256: sha256('old') }] }),
  ]);
  const changes = await plan(composed, observations, ['shell'], nodeHome);
  expect(changes.map((c) => [c.action, c.op])).toEqual([
    [
      'install',
      operation(filesFile, {
        path: '~/.zshrc',
        content: zshrc?.content ?? '',
        replaces: null,
        syntax: 'zsh',
      }),
    ],
    [
      'update',
      operation(filesFile, {
        path: '~/.bashrc',
        content: bashrc?.content ?? '',
        replaces: sha256('old'),
        syntax: 'bash',
      }),
    ],
  ]);
});

test('apps: a hand-installed app with a cask converts, an undeclared one is unmanaged, external ones are ignored', async () => {
  const composed = await compose(
    repo({
      'layers/base/apps.yaml':
        'casks:\n  - { name: Ghostty, cask: ghostty }\nexternal:\n  - { name: Router, managedBy: team }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('apps', {
      apps: [
        { name: 'Ghostty', bundleId: 'g', source: 'manual' },
        { name: 'Router', bundleId: 'r', source: 'manual' },
        { name: 'Zed', bundleId: 'z', source: 'manual' },
      ],
    }),
    captured('packages.brew', { casks: [], formulae: [], taps: [] }),
  ]);
  const changes = await plan(composed, observations, ['apps'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([
    ['convert', 'Ghostty'],
    ['unmanaged', 'Zed'],
  ]);
});

test('codex installs through mise, and its app-managed config entries are not reported', async () => {
  const composed = await compose(
    repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }),
    host,
  );
  const observations = new Map([
    captured('mise', {
      config: { exists: false },
      tools: { node: [{ requested: 'latest', version: '26', installed: true }] },
    }),
    captured('harness.codex', {
      version: 'bundled with ChatGPT.app',
      settings: { values: { notify: ['x'], model: 'gpt-x' } },
      instructions: { exists: false, path: '~/.codex/AGENTS.md' },
      skills: [],
      marketplaces: { 'openai-bundled': {} },
      plugins: { 'browser@openai-bundled': { enabled: true } },
      mcpServers: { node_repl: {} },
      extras: { cliOnPath: false },
    }),
  ]);
  const changes = await plan(composed, observations, ['mise', 'harness.codex'], nodeHome);
  expect(changes.map((c) => [c.provider, c.action, c.item])).toEqual([
    ['mise', 'install', 'codex'],
    ['mise', 'install', '~/.config/mise/config.toml'],
    ['harness.codex', 'install', 'Codex'],
    ['harness.codex', 'unmanaged', 'settings.model'],
  ]);
});

test('a declared entry matches its observation whatever the key order', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/plugins.yaml':
        'marketplaces:\n  official: { source: github, repo: a/b }\n',
    }),
    { ...host, harnesses: ['claude'] },
  );
  const observations = new Map([
    captured('harness.claude', {
      version: '2.1',
      settings: { values: {} },
      instructions: { exists: false, path: '~/.claude/CLAUDE.md' },
      skills: [],
      marketplaces: { official: { repo: 'a/b', source: 'github' } },
      plugins: {},
      mcpServers: {},
      extras: {},
    }),
  ]);
  expect(await plan(composed, observations, ['harness.claude'], nodeHome)).toEqual([]);
});

test('a declared CLI skill installs for every listed harness, adds the skills CLI to mise, and is not unmanaged in a harness', async () => {
  const composed = await compose(
    repo({
      'layers/base/skills.yaml':
        'install:\n  - { name: grilling, source: https://github.com/o/skills }\n  - { name: only-claude, source: a/b, harnesses: [claude] }\n',
    }),
    host,
  );
  const before = await plan(composed, new Map(), ['skills'], nodeHome);
  const needsSkillsCli = ['mise.tool:npm:skills'];
  expect(before.map((c) => c.op)).toEqual([
    operation(
      skillsCliSkill,
      {
        state: 'present',
        source: 'https://github.com/o/skills',
        skill: 'grilling',
        agents: ['claude-code', 'codex'],
      },
      needsSkillsCli,
    ),
    operation(
      skillsCliSkill,
      { state: 'present', source: 'a/b', skill: 'only-claude', agents: ['claude-code'] },
      needsSkillsCli,
    ),
  ]);
  expect(before.map((c) => c.satisfied)).toEqual([[], []]);

  const observations = new Map([
    captured('skills', {
      installed: {
        grilling: { source: 'o/skills' },
        'only-claude': { source: 'a/b' },
        stray: { source: 'x/y' },
      },
    }),
    captured('mise', {
      config: { exists: true, sha256: '' },
      tools: { 'npm:skills': [{ requested: 'latest', version: '1', installed: true }] },
    }),
    captured('harness.claude', {
      version: '2.1',
      settings: { values: {} },
      instructions: { exists: false, path: '~/.claude/CLAUDE.md' },
      skills: [
        {
          name: 'grilling',
          path: '~/.claude/skills/grilling',
          linkTo: '~/.agents/skills/grilling',
          sha256: 'h',
          description: null,
        },
        {
          name: 'only-claude',
          path: '~/.claude/skills/only-claude',
          linkTo: '~/.agents/skills/only-claude',
          sha256: 'h',
          description: null,
        },
      ],
      marketplaces: {},
      plugins: {},
      mcpServers: {},
      extras: {},
    }),
    captured('harness.codex', {
      skills: [
        {
          name: 'grilling',
          path: '~/.agents/skills/grilling',
          linkTo: null,
          sha256: 'h',
          description: null,
        },
      ],
    }),
  ]);
  const after = await plan(composed, observations, ['skills', 'harness.claude'], nodeHome);
  expect(after.map((c) => [c.provider, c.action, c.item])).toEqual([
    ['skills', 'unmanaged', 'stray'],
  ]);
});

test('workspaces: a missing repo is cloned, an untrusted one is trusted, and missing tools are installed', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: api, remote: git@github.com:o/api.git, branch: main }\n  - { name: web, remote: git@github.com:o/web.git }\n  - { name: wild, remote: null, trust: false }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      workspaces: [
        {
          name: 'web',
          git: { remote: 'git@github.com:o/web.git', branch: 'main' },
          mise: { trusted: false, missing: ['node@22'] },
        },
        {
          name: 'wild',
          git: { remote: null, branch: 'main' },
          mise: { trusted: false, missing: ['bun@1'] },
        },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  const api = operation(workspaceClone, {
    dir: '~/code/api',
    remote: 'git@github.com:o/api.git',
    branch: 'main',
  });
  const apiTrust = operation(miseTrust, { dir: '~/code/api' }, [api.id, miseId]);
  const webTrust = operation(miseTrust, { dir: '~/code/web' }, [
    `workspace.clone:~/code/web`,
    miseId,
  ]);
  expect(changes.map((c) => c.op)).toEqual([
    api,
    apiTrust,
    operation(miseDirTools, { dir: '~/code/api' }, [apiTrust.id]),
    webTrust,
    operation(miseDirTools, { dir: '~/code/web' }, [webTrust.id]),
  ]);
  // The planner reports what it found already true: web's clone, and mise itself.
  expect(changes.map((c) => c.satisfied ?? [])).toEqual([
    [],
    [miseId],
    [],
    ['workspace.clone:~/code/web', miseId],
    [],
  ]);
});

test('workspaces: a run keeps the order of clone, trust, tools, and drops a clone found already there', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n  - { name: web, remote: r/web }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      workspaces: [
        {
          name: 'web',
          git: { remote: 'r/web', branch: 'main' },
          mise: { trusted: true, missing: ['node@22'] },
        },
      ],
    }),
  ]);
  const run = planRun(await plan(composed, observations, ['workspaces'], nodeHome), ['workspaces']);
  expect(run.map((op) => [op.id, op.requires])).toEqual([
    ['workspace.clone:~/code/api', []],
    ['mise.trust:~/code/api', ['workspace.clone:~/code/api']],
    ['mise.dir-tools:~/code/api', ['mise.trust:~/code/api']],
    // web's config is already trusted, so nothing trusts it, and nothing is required of it.
    ['mise.dir-tools:~/code/web', []],
  ]);
});

test('workspaces: when mise is not on the host, its install joins the run once, ahead of what needs it', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n  - { name: web, remote: r/web }\n',
    }),
    host,
  );
  const observations = new Map<string, CaptureOutcome>([
    captured('workspaces', { root: '~/code', workspaces: [] }),
    ['mise', { provider: 'mise', status: 'absent', summary: 'mise is not installed' }],
  ]);
  const run = planRun(await plan(composed, observations, ['workspaces'], nodeHome), ['workspaces']);
  expect(run.map((op) => op.id).filter((id) => id.startsWith('installer.tool'))).toEqual([miseId]);
  expect(run.find((op) => op.id === 'mise.trust:~/code/api')?.requires).toEqual([
    'workspace.clone:~/code/api',
    miseId,
  ]);
});

test('when mise is absent, the shown plan has one row for the mise install the run carries out once', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': 'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n',
      'layers/base/mise.yaml': 'tools:\n  node: latest\n',
    }),
    host,
  );
  const observations = new Map<string, CaptureOutcome>([
    captured('workspaces', { root: '~/code', workspaces: [] }),
    ['mise', { provider: 'mise', status: 'absent', summary: 'mise is not installed' }],
  ]);
  const changes = await plan(composed, observations, ['mise', 'workspaces'], nodeHome);
  const rows = changes.filter((c) => c.op?.id === miseId);
  expect(rows).toHaveLength(1);
  expect(planRun(changes, ['mise', 'workspaces']).filter((op) => op.id === miseId)).toHaveLength(1);
  // Each planner still adds its own row when it runs alone.
  const alone = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(alone.filter((c) => c.op?.id === miseId)).toHaveLength(1);
});

test('workspaces: a run of this planner alone drops the prerequisites it did not select', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': 'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([captured('workspaces', { workspaces: [] })]),
    ['workspaces'],
    nodeHome,
  );
  // mise is assumed present here, so mise.trust requires nothing of the mise planner.
  expect(planRun(changes, ['workspaces']).map((op) => [op.id, op.requires])).toEqual([
    ['workspace.clone:~/code/api', []],
    ['mise.trust:~/code/api', ['workspace.clone:~/code/api']],
    ['mise.dir-tools:~/code/api', ['mise.trust:~/code/api']],
  ]);
});

test('workspaces: a folder that is not a clone of the declared remote is reported, and nothing more is planned for it', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: fork, remote: r/api }\n  - { name: bare, remote: r/bare }\n  - { name: plain, remote: r/plain }\n',
    }),
    host,
  );
  const folder = (name: string, git: unknown) => ({
    name,
    git,
    mise: { trusted: false, missing: ['node@22'] },
    t3Project: false,
  });
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      t3: '~/.t3/bin/t3',
      workspaces: [
        folder('fork', { remote: 'r/fork', branch: 'main' }),
        folder('bare', { remote: null, branch: 'main' }),
        folder('plain', null),
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op ?? null])).toEqual([
    ['update', '~/code/fork', null],
    ['update', '~/code/bare', null],
    ['update', '~/code/plain', null],
  ]);
});

test('workspaces: a clone with several origin URLs is reported as that, not as an unset origin', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: many, remote: r/many }\n  - { name: none, remote: r/none }\n',
    }),
    host,
  );
  const folder = (name: string, git: unknown) => ({ name, git, mise: null, t3Project: false });
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      workspaces: [
        folder('many', { remote: null, branch: 'main', severalOrigins: true }),
        folder('none', { remote: null, branch: 'main' }),
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(changes.map((c) => c.detail)).toEqual([
    'several origin URLs, declared r/many; handspike leaves remotes to you',
    'origin is unset, declared r/none; handspike leaves remotes to you',
  ]);
});

test('workspaces: a remote declared in full under the home folder matches the captured ~/ origin', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: api, remote: /home/user/bare/api.git, trust: false, t3: false }\n  - { name: web, remote: "file:///home/user/bare/web.git", trust: false, t3: false }\n  - { name: other, remote: /home/other/bare/api.git, trust: false, t3: false }\n',
    }),
    host,
  );
  const folder = (name: string, remote: string) => ({
    name,
    git: { remote, branch: 'main' },
    mise: null,
    t3Project: false,
  });
  // Capture records the origin in the `~/` form.
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      t3: null,
      workspaces: [
        folder('api', '~/bare/api.git'),
        folder('web', 'file://~/bare/web.git'),
        folder('other', '~/bare/api.git'),
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([['update', '~/code/other']]);
});

test('workspaces: a saved origin with a user or token in it is compared and shown without it', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: same, remote: https://example.com/api.git, trust: false, t3: false }\n  - { name: fork, remote: https://example.com/api.git, trust: false, t3: false }\n',
    }),
    host,
  );
  const folder = (name: string, remote: string) => ({
    name,
    git: { remote, branch: 'main' },
    mise: { trusted: null, missing: [] },
    t3Project: false,
  });
  // State saved before capture left the user and token out still holds them.
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      t3: null,
      workspaces: [
        folder('same', 'https://user:example-live-token@example.com/api.git'),
        folder('fork', 'https://example-live-token@elsewhere.example/api.git'),
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([['update', '~/code/fork']]);
  expect(JSON.stringify(changes)).not.toContain('example-live-token');
});

test('workspaces: a folder declared with no remote keeps its mise setup and T3 project', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': 'root: ~/code\nrepos:\n  - { name: notes, remote: null }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      t3: '~/.t3/bin/t3',
      workspaces: [
        {
          name: 'notes',
          git: null,
          mise: { trusted: false, missing: ['node@22'] },
          t3Project: false,
        },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(planRun(changes, ['workspaces']).map((op) => [op.id, op.requires])).toEqual([
    ['mise.trust:~/code/notes', []],
    ['mise.dir-tools:~/code/notes', ['mise.trust:~/code/notes']],
    ['t3.project:~/code/notes', []],
  ]);
});

test('workspaces: a folder whose trust capture could not read is trusted', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': 'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('workspaces', {
      root: '~/code',
      workspaces: [
        {
          name: 'api',
          git: { remote: 'r/api', branch: 'main' },
          mise: { trusted: null, missing: [] },
        },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['workspaces'], nodeHome);
  expect(planRun(changes, ['workspaces']).map((op) => [op.id, op.requires])).toEqual([
    ['mise.trust:~/code/api', []],
  ]);
});

test('workspaces: on a host with t3, every declared workspace becomes a T3 Code project unless it opts out', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code\nrepos:\n  - { name: api, remote: r/api }\n  - { name: web, remote: r/web }\n  - { name: done, remote: r/done }\n  - { name: off, remote: r/off, t3: false }\n',
    }),
    host,
  );
  const workspace = (name: string, isProject: boolean) => ({
    name,
    git: { remote: `r/${name}`, branch: 'main' },
    mise: null,
    t3Project: isProject,
  });
  const observe = (t3: string | null) =>
    new Map([
      captured('workspaces', {
        root: '~/code',
        t3,
        workspaces: [workspace('web', false), workspace('done', true), workspace('off', false)],
      }),
    ]);
  const clone = operation(workspaceClone, { dir: '~/code/api', remote: 'r/api', branch: null });
  const trust = operation(miseTrust, { dir: '~/code/api' }, [clone.id, miseId]);
  const tools = operation(miseDirTools, { dir: '~/code/api' }, [trust.id]);
  expect(
    (await plan(composed, observe('~/.t3/bin/t3'), ['workspaces'], nodeHome)).map((c) => c.op),
  ).toEqual([
    clone,
    trust,
    tools,
    operation(t3Project, { dir: '~/code/api', title: 'api' }, [clone.id]),
    operation(t3Project, { dir: '~/code/web', title: 'web' }, ['workspace.clone:~/code/web']),
  ]);
  expect((await plan(composed, observe(null), ['workspaces'], nodeHome)).map((c) => c.op)).toEqual([
    clone,
    trust,
    tools,
  ]);
  // `web` is already cloned, so its project requires nothing the run does not hold.
  const run = planRun(await plan(composed, observe('~/.t3/bin/t3'), ['workspaces'], nodeHome), [
    'workspaces',
  ]);
  expect(run.find((op) => op.id === 't3.project:~/code/web')?.requires).toEqual([]);
});

test('workspaces: a repo is planned under the root as the path rule gives it', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code//work/\nrepos:\n  - { name: api, remote: r/api }\n',
    }),
    host,
  );
  const changes = await plan(composed, new Map(), ['workspaces'], nodeHome);
  expect(changes.map((c) => [c.item, (c.op as Operation).id])).toEqual([
    ['~/code/work/api', 'workspace.clone:~/code/work/api'],
    ['~/code/work/api (mise)', 'mise.trust:~/code/work/api'],
    ['~/code/work/api (mise)', 'mise.dir-tools:~/code/work/api'],
  ]);
});

test('workspaces: a repo whose name is .. fails the plan with the path error', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': "root: ~/code\nrepos:\n  - { name: '..', remote: r/up }\n",
    }),
    host,
  );
  await expect(plan(composed, new Map(), ['workspaces'], nodeHome)).rejects.toThrow(/^EINVAL: /);
});

test('mise settings declared in layers render into the owned global config, merged across layers', async () => {
  const composed = await compose(
    repo({
      'layers/base/mise.yaml':
        'tools:\n  node: latest\nsettings:\n  self_update:\n    auto: true\n',
      'layers/os-darwin/mise.yaml': 'settings:\n  experimental: true\n',
    }),
    host,
  );
  expect(renderMiseConfig(composed).split('\n\n').slice(1).join('\n\n')).toBe(
    '[tools]\ncodex = "latest"\nnode = "latest"\n\n[settings]\nexperimental = true\nminimum_release_age_excludes = [ "codex" ]\n\n[settings.self_update]\nauto = true\n\n',
  );
});

test('harness CLIs that mise installs skip the minimum release age, alongside declared excludes', async () => {
  const composed = await compose(
    repo({
      'layers/base/mise.yaml':
        'tools:\n  node: latest\nsettings:\n  minimum_release_age_excludes: [node, codex]\n',
    }),
    { ...host, harnesses: ['claude', 'codex', 'grok'] },
  );
  expect(renderMiseConfig(composed)).toContain(
    'minimum_release_age_excludes = [ "codex", "grok", "node" ]',
  );
  const bare = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }), {
    ...host,
    harnesses: ['claude'],
  });
  expect(renderMiseConfig(bare)).not.toContain('[settings]');
});

test('a host without mise gets the standalone install before its tools', async () => {
  const composed = await compose(repo({ 'layers/base/mise.yaml': 'tools:\n  node: latest\n' }), {
    ...host,
    harnesses: [],
  });
  const changes = await plan(
    composed,
    new Map([['mise', { provider: 'mise', status: 'absent', summary: '' }]]),
    ['mise'],
    nodeHome,
  );
  expect(
    changes.map((c) => (c.op !== undefined && 'formula' in c.op ? c.op.formula : null)),
  ).toEqual(['installer.tool', 'mise.tool', 'files.file']);
  // The config is written first, then mise installed, then the tools: the order hq ran them in.
  expect(planRun(changes, ['mise']).map((o) => o.id)).toEqual([
    'files.file:~/.config/mise/config.toml',
    'installer.tool:mise',
    'mise.tool:node',
  ]);
});

test('files: copies keep their bytes, .toml.yaml data merges across layers, and a matching file plans nothing', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/.config/tmux/tmux.conf': 'set -g mouse on\n',
      'layers/base/files/.config/app/settings.yaml': 'copied: true\n',
      'layers/base/files/.config/starship.toml.yaml':
        'palette: host\npalettes:\n  host: { accent: "#d65d0e", fg: "#fbf1c7" }\n',
      'layers/os-darwin/files/.config/starship.toml.yaml':
        'palettes:\n  host: { accent: "#b16286" }\n',
    }),
    host,
  );
  const tmux = 'set -g mouse on\n';
  const observations = new Map([
    captured('files', {
      files: [{ path: '~/.config/tmux/tmux.conf', exists: true, sha256: sha256(tmux) }],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([
    ['install', '~/.config/app/settings.yaml'],
    ['install', '~/.config/starship.toml'],
  ]);
  expect(changes[0]?.file?.after).toBe('copied: true\n');
  const starship = changes[1]?.file?.after ?? '';
  expect(starship).toMatch(/^# Managed by handspike\./);
  expect(starship).toContain('accent = "#b16286"');
  expect(starship).toContain('fg = "#fbf1c7"');
});

test('files: a folder, a link, or a file too long to read at an owned path is reported, not written over', async () => {
  const composed = await compose(
    repo({
      'layers/base/files/.config/a.conf': 'a\n',
      'layers/base/files/.config/b.conf': 'b\n',
      'layers/base/files/.config/c.conf': 'c\n',
    }),
    host,
  );
  const observations = new Map([
    captured('files', {
      files: [
        { path: '~/.config/a.conf', exists: true, type: 'directory' },
        { path: '~/.config/b.conf', exists: true, type: 'symlink', linkTarget: 'elsewhere' },
        { path: '~/.config/c.conf', exists: true, size: 5_000_000 },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    ['missing', '~/.config/a.conf', undefined],
    ['missing', '~/.config/b.conf', undefined],
    ['missing', '~/.config/c.conf', undefined],
  ]);
  expect(changes[0]?.detail).toBe(
    'a directory is at ~/.config/a.conf, not a file; handspike will not replace it',
  );
  expect(changes[1]?.detail).toContain('a link to elsewhere is at ~/.config/b.conf');
  expect(changes[2]?.detail).toContain('5000000 bytes');
});

test('files: a layer file over the bound capture reads is refused, never installed, so it is never left unreadable', async () => {
  const big = `${'a'.repeat(maxFileBytes)}\n`;
  const composed = await compose(repo({ 'layers/base/files/.config/big.conf': big }), host);
  const first = await plan(
    composed,
    new Map([captured('files', { files: [{ path: '~/.config/big.conf', exists: false }] })]),
    ['files'],
    nodeHome,
  );
  expect(first.map((c) => [c.action, c.item, c.op])).toEqual([
    ['missing', '~/.config/big.conf', undefined],
  ]);
  expect(first[0]?.detail).toBe(
    `base/files/.config/big.conf is over the ${maxFileBytes} bytes handspike reads back of one file, so it will not write it`,
  );
});

test('files: a small file capture did not read for its total budget is reported as such, not as too long', async () => {
  const composed = await compose(repo({ 'layers/base/files/z.conf': 'z\n' }), host);
  const changes = await plan(
    composed,
    new Map([captured('files', { files: [{ path: '~/z.conf', exists: true, size: 7 }] })]),
    ['files'],
    nodeHome,
  );
  expect(changes.map((c) => [c.action, c.item, c.detail])).toEqual([
    [
      'missing',
      '~/z.conf',
      `~/z.conf was not read, as capture reads at most ${maxTotalBytes} bytes of the owned files in all; handspike will not replace it`,
    ],
  ]);
});

test('git: declared keys are set by git name, matching ones plan nothing, and credential helpers are left to gh', async () => {
  const composed = await compose(
    repo({
      'layers/base/gitconfig.yaml':
        'init: { defaultBranch: main }\npush: { autoSetupRemote: true }\nalias: { st: status }\nurl:\n  "git@github.com:": { insteadOf: "https://github.com/" }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('git', {
      values: {
        'init.defaultbranch': ['master'],
        'alias.st': ['status'],
        'credential.https://github.com.helper': ['', '!gh auth git-credential'],
        'user.name': ['Someone'],
      },
    }),
  ]);
  const changes = await plan(composed, observations, ['git'], nodeHome);
  expect(changes.map((c) => [c.action, c.item])).toEqual([
    ['update', 'init.defaultbranch'],
    ['install', 'push.autosetupremote'],
    ['install', 'url.git@github.com:.insteadof'],
    ['unmanaged', 'user.name'],
  ]);
  expect(planRun(changes)).toEqual(
    [
      { key: 'init.defaultbranch', value: 'main' },
      { key: 'push.autosetupremote', value: 'true' },
      { key: 'url.git@github.com:.insteadof', value: 'https://github.com/' },
    ].map((inputs) => operation(gitConfig, inputs)),
  );
});

test('a git value declared in full under the home folder matches the captured ~/ value', async () => {
  const composed = await compose(
    repo({ 'layers/base/gitconfig.yaml': 'core: { excludesFile: /home/user/.gitignore }\n' }),
    host,
  );
  const observations = new Map([
    captured('git', { values: { 'core.excludesfile': ['~/.gitignore'] } }),
  ]);
  expect(await plan(composed, observations, ['git'], nodeHome)).toEqual([]);
});

test('a new git value is shown in the form capture would record, not as declared', async () => {
  const composed = await compose(
    repo({ 'layers/base/gitconfig.yaml': 'core: { excludesFile: /home/user/.gitignore }\n' }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([captured('git', { values: {} })]),
    ['git'],
    nodeHome,
  );
  expect(changes.map((c) => [c.action, c.item, c.detail])).toEqual([
    ['install', 'core.excludesfile', 'set to "~/.gitignore"'],
  ]);
  // The operation still carries the declaration as written.
  expect(changes[0]?.op?.inputs).toEqual({
    key: 'core.excludesfile',
    value: '/home/user/.gitignore',
  });
});

test('a git path under a secret-like key name, captured redacted, matches its ~/ or full declaration', async () => {
  // `cookie` in http.cookieFile is a secret-like name, so capture records the value's fingerprint.
  const outcomes = await capture([gitProvider], {
    host,
    home: nodeHome,
    env: {},
    run: async (_command, args) => ({
      code: 0,
      stdout:
        args[0] === '--version'
          ? 'git version 2.50.0\n'
          : 'http.cookiefile\n/home/user/.gitcookies\0',
      stderr: '',
    }),
    workspaceRoot: '~/workspaces',
    files: [],
    executor: scriptedExecutor(nodeHome),
    signal: new AbortController().signal,
    memo: (_key, read) => read(),
  });
  const observations = new Map(outcomes.map((o) => [o.provider, o]));
  expect(JSON.stringify(observations.get('git'))).not.toContain('gitcookies');
  for (const declared of ['~/.gitcookies', '/home/user/.gitcookies']) {
    const composed = await compose(
      repo({ 'layers/base/gitconfig.yaml': `http: { cookieFile: "${declared}" }\n` }),
      host,
    );
    expect(await plan(composed, observations, ['git'], nodeHome)).toEqual([]);
  }
  const other = await compose(
    repo({ 'layers/base/gitconfig.yaml': 'http: { cookieFile: ~/.othercookies }\n' }),
    host,
  );
  const changes = await plan(other, observations, ['git'], nodeHome);
  expect(changes.map((c) => [c.item, c.action])).toEqual([['http.cookiefile', 'update']]);
  // The change's detail shows the declaration as capture would record it: redacted under its key.
  expect(changes[0]?.detail).not.toContain('othercookies');
  // The operation still carries the declaration as written, never the redacted form shown.
  expect(changes[0]?.op?.inputs).toEqual({ key: 'http.cookiefile', value: '~/.othercookies' });
});

/** A homebrew/core formula as capture records it from `brew info`. */
const core = (name: string, more: { aliases?: string[]; oldnames?: string[] } = {}) => ({
  name,
  version: '1.0',
  tap: 'homebrew/core',
  aliases: [],
  oldnames: [],
  ...more,
});

/** A tap as capture records it from `brew tap-info`. */
const tapRemote = (name: string, remote: string | null) => ({ name, remote });

test('brew casks that are not apps, such as fonts, install when missing and plan nothing once present', async () => {
  const composed = await compose(
    repo({
      'layers/base/packages.yaml':
        'brew:\n  casks: [font-hack-nerd-font, font-fira-code-nerd-font]\n',
    }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', {
      casks: [
        { name: 'font-hack-nerd-font', version: '1.0', tap: 'homebrew/cask', old_tokens: [] },
      ],
      formulae: [],
      taps: [],
    }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      'font-fira-code-nerd-font',
      operation(brewCask, { cask: 'font-fira-code-nerd-font' }),
    ],
  ]);
});

test('a brew tap installs when missing, from its url when one is given, and plans nothing once tapped', async () => {
  const composed = await compose(
    repo({
      'layers/base/packages.yaml':
        'brew:\n  taps:\n    - { name: me/tools, url: https://example.com/tools.git }\n    - { name: me/plain }\n    - { name: me/present }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', {
      casks: [],
      formulae: [],
      taps: [tapRemote('me/present', 'https://github.com/me/homebrew-present')],
    }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      'me/tools',
      operation(brewTap, { tap: 'me/tools', url: 'https://example.com/tools.git' }),
    ],
    ['install', 'me/plain', operation(brewTap, { tap: 'me/plain' })],
  ]);
});

test('brew state saved in the older shape is refused with what to do, not read as nothing installed', async () => {
  const composed = await compose(
    repo({ 'layers/base/packages.yaml': 'brew:\n  taps:\n    - { name: me/present }\n' }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', { casks: [], formulae: [], taps: ['me/present'] }),
  ]);
  await expect(plan(composed, observations, ['packages.brew'], nodeHome)).rejects.toThrow(
    /older handspike.*capture/,
  );
});

const brewComposed = (yaml: string, apps?: string) =>
  compose(
    repo({
      'layers/base/packages.yaml': yaml,
      ...(apps === undefined ? {} : { 'layers/base/apps.yaml': apps }),
    }),
    host,
  );

test('brew formulae install when missing and upgrade when behind, each as one operation that follows the latest release', async () => {
  const composed = await brewComposed('brew:\n  formulae: [jq, ripgrep, fd]\n');
  const observations = new Map([
    captured('packages.brew', {
      casks: [],
      taps: [],
      formulae: [core('ripgrep'), core('fd')],
      outdated: [{ name: 'ripgrep', current: '14.0', latest: '14.1' }],
    }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.detail, c.op])).toEqual([
    ['install', 'jq', 'formula', operation(brewFormula, { name: 'jq', latest: true })],
    ['update', 'ripgrep', '14.0 → 14.1', operation(brewFormula, { name: 'ripgrep', latest: true })],
  ]);
});

test('a brew tap url declared in full under the home folder matches the captured ~/ remote, and its formula counts it done', async () => {
  const composed = await compose(
    repo({
      'layers/base/packages.yaml':
        'brew:\n  taps:\n    - { name: me/tools, url: /home/user/taps/tools.git }\n  formulae: [me/tools/a]\n',
    }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', {
      casks: [],
      formulae: [],
      taps: [tapRemote('me/tools', '~/taps/tools')],
    }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew'], nodeHome);
  expect(changes.map((c) => [c.item, c.satisfied])).toEqual([
    ['me/tools/a', ['brew.tap:me/tools']],
  ]);
});

test('a brew tap url with a user and token matches the captured remote for a home of /', async () => {
  // Capture records the remote without its user and token, then in the form, which for a home of
  // `/` rewrites `//`; the declared url is compared the same way.
  const composed = await compose(
    repo({
      'layers/base/packages.yaml':
        'brew:\n  taps:\n    - { name: me/tools, url: "https://user:token@github.com/me/homebrew-tools" }\n',
    }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', {
      casks: [],
      formulae: [],
      taps: [tapRemote('me/tools', 'https:~/github.com/me/homebrew-tools')],
    }),
  ]);
  expect(await plan(composed, observations, ['packages.brew'], '/')).toEqual([]);
});

test('a formula from a declared tap requires that tap, and reports it already true when it is installed', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools }\n    - { name: me/done }\n  formulae: [me/tools/a, me/done/b, other/x/c]\n',
  );
  const observations = new Map([
    captured('packages.brew', {
      casks: [],
      formulae: [],
      taps: [tapRemote('me/done', 'https://github.com/me/homebrew-done')],
    }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew'], nodeHome);
  const formulae = changes.filter((c) => c.detail === 'formula');
  expect(
    formulae.map((c) => [
      c.item,
      (c.op as unknown as { requires: string[] }).requires,
      c.satisfied,
    ]),
  ).toEqual([
    ['me/tools/a', ['brew.tap:me/tools'], undefined],
    ['me/done/b', ['brew.tap:me/done'], ['brew.tap:me/done']],
    ['other/x/c', [], undefined],
  ]);
  expect(planRun(changes).map((o) => [o.id, o.requires])).toEqual([
    ['brew.tap:me/tools', []],
    ['brew.formula:me/tools/a', ['brew.tap:me/tools']],
    ['brew.formula:me/done/b', []],
    ['brew.formula:other/x/c', []],
  ]);
});

test('a cask declared under both apps and packages is one operation, not a planning conflict', async () => {
  const composed = await brewComposed(
    'brew:\n  casks: [ghostty]\n',
    'casks:\n  - { name: Ghostty, cask: ghostty }\n',
  );
  const observations = new Map([
    captured('apps', { apps: [{ name: 'Ghostty', bundleId: 'g', source: 'manual' }] }),
    captured('packages.brew', { casks: [], formulae: [], taps: [] }),
  ]);
  const changes = await plan(composed, observations, ['apps', 'packages.brew'], nodeHome);
  expect(changes.filter((c) => c.op !== undefined).map((c) => [c.provider, c.action])).toEqual([
    ['packages.brew', 'install'],
    ['apps', 'convert'],
  ]);
  expect(planRun(changes)).toEqual([operation(brewCask, { cask: 'ghostty' })]);
});

test('files: a copy that is not UTF-8 text is reported and never written, whatever is on the Node', async () => {
  const dir = repo({ 'layers/base/files/.config/a.conf': 'text\n' });
  // Bytes that are not valid UTF-8, as a compiled tool's are.
  const bytes = Buffer.from([127, 69, 76, 70, 255, 254, 0, 10]);
  mkdirSync(join(dir, 'layers/base/files/.local/bin'), { recursive: true });
  writeFileSync(join(dir, 'layers/base/files/.local/bin/tool'), bytes);
  const composed = await compose(dir, host);
  const text = { path: '~/.config/a.conf', exists: true, sha256: sha256('text\n') };
  for (const tool of [
    { path: '~/.local/bin/tool', exists: false },
    { path: '~/.local/bin/tool', exists: true, sha256: sha256(bytes), executable: false },
    { path: '~/.local/bin/tool', exists: true, sha256: sha256('other'), executable: false },
  ]) {
    const changes = await plan(
      composed,
      new Map([captured('files', { files: [text, tool] })]),
      ['files'],
      nodeHome,
    );
    expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
      ['missing', '~/.local/bin/tool', undefined],
    ]);
    expect(changes[0]?.detail).toContain('is not UTF-8 text');
  }
});

test('files: an executable layer file is written executable, and a copy that lost the bit is updated', async () => {
  const dir = repo({
    'layers/base/files/.local/bin/tool': '#!/bin/sh\n',
    'layers/base/files/.config/plain': 'p\n',
  });
  chmodSync(join(dir, 'layers/base/files/.local/bin/tool'), 0o755);
  const composed = await compose(dir, host);
  const observations = new Map([
    captured('files', {
      files: [
        { path: '~/.config/plain', exists: true, sha256: sha256('p\n'), executable: false },
        {
          path: '~/.local/bin/tool',
          exists: true,
          sha256: sha256('#!/bin/sh\n'),
          executable: false,
        },
      ],
    }),
  ]);
  const changes = await plan(composed, observations, ['files'], nodeHome);
  expect(changes.map((c) => [c.action, c.item, c.op?.inputs])).toEqual([
    [
      'update',
      '~/.local/bin/tool',
      {
        path: '~/.local/bin/tool',
        content: '#!/bin/sh\n',
        replaces: sha256('#!/bin/sh\n'),
        mode: 0o755,
      },
    ],
  ]);
});

test('handspike: the repo build installs to ~/.local/bin/handspike, a matching copy plans nothing, and a missing build says how to make it', async () => {
  const dir = repo({ 'cli/dist/handspike': 'binary-v1' });
  const composed = await compose(dir, host);
  const install = await plan(
    composed,
    new Map([captured('handspike', { exists: false })]),
    ['handspike'],
    nodeHome,
  );
  expect(install.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      '~/.local/bin/handspike',
      operation(handspikeBinary, {
        path: '~/.local/bin/handspike',
        source: join(dir, 'cli/dist/handspike'),
        sha256: sha256('binary-v1'),
        mode: 0o755,
      }),
    ],
  ]);
  expect(
    await plan(
      composed,
      new Map([captured('handspike', { exists: true, sha256: sha256('binary-v1'), mode: 0o755 })]),
      ['handspike'],
      nodeHome,
    ),
  ).toEqual([]);
  const wrongMode = await plan(
    composed,
    new Map([captured('handspike', { exists: true, sha256: sha256('binary-v1'), mode: 0o4755 })]),
    ['handspike'],
    nodeHome,
  );
  expect(wrongMode.map((c) => c.action)).toEqual(['update']);
  // A link or a folder at the path is captured with no hash: the install is planned, and the formula
  // then reports the shape.
  const notAFile = await plan(
    composed,
    new Map([captured('handspike', { exists: true })]),
    ['handspike'],
    nodeHome,
  );
  expect(notAFile.map((c) => c.action)).toEqual(['update']);
  const unbuilt = await plan(
    await compose(repo({}), host),
    new Map([captured('handspike', { exists: false })]),
    ['handspike'],
    nodeHome,
  );
  expect(unbuilt.map((c) => [c.action, c.op])).toEqual([['missing', undefined]]);
});

test('a formula declared by an alias or an old name is the installed one: not planned, not unmanaged, and upgraded when it is behind', async () => {
  const composed = await brewComposed('brew:\n  formulae: [gpg, pinentry-mac-old]\n');
  const held = await plan(
    composed,
    new Map([
      captured('packages.brew', {
        casks: [],
        taps: [],
        formulae: [
          core('gnupg', { aliases: ['gnupg@2.5', 'gpg', 'gpg2'] }),
          core('pinentry-mac', { oldnames: ['pinentry-mac-old'] }),
        ],
      }),
    ]),
    ['packages.brew'],
    nodeHome,
  );
  expect(held).toEqual([]);
  const behind = await plan(
    composed,
    new Map([
      captured('packages.brew', {
        casks: [],
        taps: [],
        formulae: [
          core('gnupg', { aliases: ['gpg'] }),
          core('pinentry-mac', { oldnames: ['pinentry-mac-old'] }),
        ],
        outdated: [{ name: 'gnupg', current: '2.4', latest: '2.5' }],
      }),
    ]),
    ['packages.brew'],
    nodeHome,
  );
  expect(behind.map((c) => [c.action, c.item, c.detail])).toEqual([['update', 'gpg', '2.4 → 2.5']]);
});

test('a short formula name that another tap’s installed formula also answers to is reported, and either full name is planned as itself', async () => {
  const tapped = {
    name: 'me/tools/jq',
    version: '1.0',
    tap: 'me/tools',
    aliases: [],
    oldnames: [],
  };
  const observations = new Map([
    captured('packages.brew', { casks: [], taps: [], formulae: [tapped] }),
  ]);
  const short = await plan(
    await brewComposed('brew:\n  formulae: [jq]\n'),
    observations,
    ['packages.brew'],
    nodeHome,
  );
  // `jq` could be the core formula or the installed me/tools/jq: nothing is planned for it but
  // the report that says which names to declare.
  expect(short.map((c) => [c.action, c.item, c.op?.id])).toEqual([
    ['missing', 'jq', undefined],
    ['unmanaged', 'me/tools/jq', undefined],
  ]);
  expect(short[0]?.detail).toContain('homebrew/core/jq');
  expect(short[0]?.detail).toContain('me/tools/jq');
  const spelled = await plan(
    await brewComposed('brew:\n  formulae: [homebrew/core/jq]\n'),
    observations,
    ['packages.brew'],
    nodeHome,
  );
  expect(spelled.map((c) => [c.action, c.item, c.op?.id])).toEqual([
    ['install', 'homebrew/core/jq', 'brew.formula:homebrew/core/jq'],
    ['unmanaged', 'me/tools/jq', undefined],
  ]);
  const full = await plan(
    await brewComposed('brew:\n  formulae: [me/tools/jq]\n'),
    observations,
    ['packages.brew'],
    nodeHome,
  );
  expect(full).toEqual([]);
});

test('a short cask token that another tap’s installed cask also answers to is reported by both planners, with no operation', async () => {
  const composed = await brewComposed(
    'brew:\n  casks: [ghostty]\n',
    'casks:\n  - { name: Ghostty, cask: ghostty }\n',
  );
  const changes = await plan(
    composed,
    new Map([
      captured('apps', { apps: [] }),
      captured('packages.brew', {
        formulae: [],
        taps: [],
        casks: [{ name: 'me/tools/ghostty', version: '1.0', tap: 'me/tools', old_tokens: [] }],
      }),
    ]),
    ['apps', 'packages.brew'],
    nodeHome,
  );
  const refused = changes.filter((c) => c.action === 'missing');
  expect(refused.map((c) => [c.provider, c.item, c.op?.id])).toEqual([
    ['packages.brew', 'ghostty', undefined],
    ['apps', 'Ghostty', undefined],
  ]);
  for (const change of refused) {
    expect(change.detail).toContain('homebrew/cask/ghostty');
    expect(change.detail).toContain('me/tools/ghostty');
  }
  expect(planRun(changes)).toEqual([]);
});

test('a formula installed from a local file, with no tap, is not another tap’s namesake', async () => {
  const local = { name: 'foo', version: '1.0', tap: null, aliases: [], oldnames: [] };
  const changes = await plan(
    await brewComposed('brew:\n  formulae: [foo]\n'),
    new Map([captured('packages.brew', { casks: [], taps: [], formulae: [local] })]),
    ['packages.brew'],
    nodeHome,
  );
  expect(changes.map((c) => [c.action, c.item])).toEqual([
    ['install', 'foo'],
    ['unmanaged', 'foo'],
  ]);
});

test('a cask declared by an old token is the installed one, under packages and under apps', async () => {
  const composed = await brewComposed(
    'brew:\n  casks: [font-old]\n',
    'casks:\n  - { name: Docker, cask: docker }\n',
  );
  const changes = await plan(
    composed,
    new Map([
      captured('apps', { apps: [{ name: 'Docker', bundleId: 'd', source: 'brew' }] }),
      captured('packages.brew', {
        formulae: [],
        taps: [],
        casks: [
          { name: 'docker-desktop', version: '4.0', tap: 'homebrew/cask', old_tokens: ['docker'] },
          { name: 'font-new', version: '1.0', tap: 'homebrew/cask', old_tokens: ['font-old'] },
        ],
      }),
    ]),
    ['apps', 'packages.brew'],
    nodeHome,
  );
  expect(changes).toEqual([]);
});

test('a declared tap present from its url, or with no url declared, is not planned and is reported already true', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools, url: "https://example.com/tools.git" }\n    - { name: me/plain }\n  formulae: [me/tools/a, me/plain/b]\n',
  );
  const changes = await plan(
    composed,
    new Map([
      captured('packages.brew', {
        casks: [],
        formulae: [],
        taps: [
          tapRemote('me/tools', 'https://example.com/tools'),
          tapRemote('me/plain', 'https://github.com/me/homebrew-plain'),
        ],
      }),
    ]),
    ['packages.brew'],
    nodeHome,
  );
  expect(changes.map((c) => [c.item, c.satisfied])).toEqual([
    ['me/tools/a', ['brew.tap:me/tools']],
    ['me/plain/b', ['brew.tap:me/plain']],
  ]);
  expect(planRun(changes).map((o) => [o.id, o.requires])).toEqual([
    ['brew.formula:me/tools/a', []],
    ['brew.formula:me/plain/b', []],
  ]);
});

test('a declared tap present from another remote is planned, and a formula from it waits for it', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools, url: "https://example.com/tools.git" }\n  formulae: [me/tools/a]\n',
  );
  const changes = await plan(
    composed,
    new Map([
      captured('packages.brew', {
        casks: [],
        formulae: [],
        taps: [tapRemote('me/tools', 'https://elsewhere.example/tools.git')],
      }),
    ]),
    ['packages.brew'],
    nodeHome,
  );
  expect(changes.map((c) => [c.item, c.satisfied])).toEqual([
    ['me/tools', undefined],
    ['me/tools/a', undefined],
  ]);
  expect(planRun(changes).map((o) => [o.id, o.requires])).toEqual([
    ['brew.tap:me/tools', []],
    ['brew.formula:me/tools/a', ['brew.tap:me/tools']],
  ]);
});

test('a tap declared in another letter case is the tap capture saw', async () => {
  const composed = await brewComposed('brew:\n  taps:\n    - { name: Me/Tools }\n');
  const changes = await plan(
    composed,
    new Map([
      captured('packages.brew', {
        casks: [],
        formulae: [],
        taps: [tapRemote('me/tools', 'https://github.com/me/homebrew-tools')],
      }),
    ]),
    ['packages.brew'],
    nodeHome,
  );
  expect(changes).toEqual([]);
});

test('a cask from a declared tap requires that tap, under packages and under apps', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools }\n    - { name: me/done }\n  casks: [me/tools/c, me/done/d]\n',
    'casks:\n  - { name: Tool, cask: me/tools/app }\n',
  );
  const changes = await plan(
    composed,
    new Map([
      captured('apps', { apps: [] }),
      captured('packages.brew', {
        casks: [],
        formulae: [],
        taps: [tapRemote('me/done', 'https://github.com/me/homebrew-done')],
      }),
    ]),
    ['apps', 'packages.brew'],
    nodeHome,
  );
  expect(planRun(changes).map((o) => [o.id, o.requires])).toEqual([
    ['brew.tap:me/tools', []],
    ['brew.cask:me/tools/c', ['brew.tap:me/tools']],
    ['brew.cask:me/done/d', []],
    ['brew.cask:me/tools/app', ['brew.tap:me/tools']],
  ]);
});

test('a run of the apps planner alone drops the tap its cask requires of the brew planner', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools }\n',
    'casks:\n  - { name: Tool, cask: me/tools/app }\n',
  );
  const observations = new Map([
    captured('apps', { apps: [] }),
    captured('packages.brew', { casks: [], formulae: [], taps: [] }),
  ]);
  const changes = await plan(composed, observations, ['apps'], nodeHome);
  expect(planRun(changes, ['apps']).map((o) => [o.id, o.requires])).toEqual([
    ['brew.cask:me/tools/app', []],
  ]);
});

test('a full run on a Node without Homebrew plans an app cask from a declared tap, requiring no tap', async () => {
  const composed = await brewComposed(
    'brew:\n  taps:\n    - { name: me/tools }\n',
    'casks:\n  - { name: Tool, cask: me/tools/app }\n',
  );
  const observations = new Map<string, CaptureOutcome>([
    captured('apps', { apps: [] }),
    [
      'packages.brew',
      { provider: 'packages.brew', status: 'absent', summary: 'brew is not installed' },
    ],
  ]);
  const changes = await plan(composed, observations, ['apps', 'packages.brew'], nodeHome);
  // The brew planner plans no tap it cannot see, so the cask must not wait for one: its own
  // probe says that brew is not installed.
  expect(planRun(changes).map((o) => [o.id, o.requires])).toEqual([['brew.cask:me/tools/app', []]]);
});

/** A harness's capture with its CLI not on PATH, so its planner installs the CLI. */
const cliMissing = (provider: string, path: string): [string, CaptureOutcome] =>
  captured(provider, {
    version: null,
    settings: { values: {} },
    instructions: { exists: false, path },
    skills: [],
    marketplaces: {},
    plugins: {},
    mcpServers: {},
    extras: { cliOnPath: false },
  });

/** Layers with a mise tool and one skills CLI install, for the limited runs below. */
const limitedRunLayers = () =>
  compose(
    repo({
      'layers/base/mise.yaml': 'tools:\n  node: latest\n',
      'layers/base/skills.yaml': 'install:\n  - { name: demo, source: o/skills }\n',
    }),
    host,
  );

/** The ids each operation of a run requires, by operation id. */
const requirements = (run: readonly Operation[]) =>
  Object.fromEntries(run.map((op) => [op.id, op.requires]));

test('a run of files and harness.codex drops what mise.tool:codex requires of the mise planner', async () => {
  const observations = new Map([
    captured('mise', { config: { exists: false }, tools: {} }),
    cliMissing('harness.codex', '~/.codex/AGENTS.md'),
  ]);
  const only = ['files', 'harness.codex'];
  const run = planRun(await plan(await limitedRunLayers(), observations, only, nodeHome), only);
  expect(requirements(run)['mise.tool:codex']).toEqual([]);
});

test('a run of skills and harness.codex drops what the skills CLI install requires of the mise planner', async () => {
  const observations = new Map([
    captured('mise', { config: { exists: false }, tools: {} }),
    cliMissing('harness.codex', '~/.codex/AGENTS.md'),
  ]);
  const only = ['skills', 'harness.codex'];
  const run = planRun(await plan(await limitedRunLayers(), observations, only, nodeHome), only);
  expect(requirements(run)['skills.cli-skill:demo']).toEqual([]);
  expect(requirements(run)['mise.tool:codex']).toEqual([]);
});

test('a run of two harnesses with mise absent drops the mise install that mise.tool:codex requires', async () => {
  const observations = new Map<string, CaptureOutcome>([
    ['mise', { provider: 'mise', status: 'absent', summary: 'mise is not installed' }],
    cliMissing('harness.claude', '~/.claude/CLAUDE.md'),
    cliMissing('harness.codex', '~/.codex/AGENTS.md'),
  ]);
  const only = ['harness.claude', 'harness.codex'];
  const run = planRun(await plan(await limitedRunLayers(), observations, only, nodeHome), only);
  expect(requirements(run)).toMatchObject({
    'installer.tool:claude': [],
    'mise.tool:codex': [],
  });
});

test('a run of one harness whose CLI mise installs drops the config and mise requirements', async () => {
  const observations = new Map<string, CaptureOutcome>([
    ['mise', { provider: 'mise', status: 'absent', summary: 'mise is not installed' }],
    cliMissing('harness.codex', '~/.codex/AGENTS.md'),
  ]);
  const only = ['harness.codex'];
  const run = planRun(await plan(await limitedRunLayers(), observations, only, nodeHome), only);
  expect(requirements(run)['mise.tool:codex']).toEqual([]);
});
