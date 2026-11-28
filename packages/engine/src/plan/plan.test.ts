import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { sha256 } from '../capture/files.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { Host } from '../fleet/schema.js';
import { operation } from '../formula/formula.js';
import { gitConfig } from '../formulas/git.js';
import { handspikeBinary } from '../formulas/handspike.js';
import { compose } from '../layers/compose.js';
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
};

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'handspike-plan-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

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
  expect(await plan(composed, observations, ['shell', 'harness.claude'])).toEqual([]);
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
  const changes = await plan(composed, observations, ['apps']);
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
  const changes = await plan(composed, observations, ['mise', 'harness.codex']);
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
  expect(await plan(composed, observations, ['harness.claude'])).toEqual([]);
});

test('a declared CLI skill installs for every listed harness, adds the skills CLI to mise, and is not unmanaged in a harness', async () => {
  const composed = await compose(
    repo({
      'layers/base/skills.yaml':
        'install:\n  - { name: grilling, source: https://github.com/o/skills }\n  - { name: only-claude, source: a/b, harnesses: [claude] }\n',
    }),
    host,
  );
  const before = await plan(composed, new Map(), ['skills']);
  expect(before.map((c) => c.op)).toEqual([
    {
      kind: 'skills-add',
      source: 'https://github.com/o/skills',
      skill: 'grilling',
      agents: ['claude-code', 'codex'],
    },
    { kind: 'skills-add', source: 'a/b', skill: 'only-claude', agents: ['claude-code'] },
  ]);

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
  const after = await plan(composed, observations, ['skills', 'harness.claude']);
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
  const changes = await plan(composed, observations, ['workspaces']);
  expect(changes.map((c) => c.op)).toEqual([
    {
      kind: 'git-clone',
      remote: 'git@github.com:o/api.git',
      dir: '~/code/api',
      branch: 'main',
      trust: true,
    },
    { kind: 'mise-trust', dir: '~/code/web' },
    { kind: 'mise-install-dir', dir: '~/code/web' },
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
  const workspace = (name: string, t3Project: boolean) => ({
    name,
    git: { remote: `r/${name}`, branch: 'main' },
    mise: null,
    t3Project,
  });
  const observe = (t3: string | null) =>
    new Map([
      captured('workspaces', {
        root: '~/code',
        t3,
        workspaces: [workspace('web', false), workspace('done', true), workspace('off', false)],
      }),
    ]);
  expect((await plan(composed, observe('~/.t3/bin/t3'), ['workspaces'])).map((c) => c.op)).toEqual([
    { kind: 'git-clone', remote: 'r/api', dir: '~/code/api', branch: null, trust: true },
    { kind: 't3-project-add', program: '~/.t3/bin/t3', dir: '~/code/api', title: 'api' },
    { kind: 't3-project-add', program: '~/.t3/bin/t3', dir: '~/code/web', title: 'web' },
  ]);
  expect((await plan(composed, observe(null), ['workspaces'])).map((c) => c.op?.kind)).toEqual([
    'git-clone',
  ]);
});

test('workspaces: a repo is planned under the root as the path rule gives it', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml':
        'root: ~/code//work/\nrepos:\n  - { name: api, remote: r/api }\n',
    }),
    host,
  );
  const changes = await plan(composed, new Map(), ['workspaces']);
  expect(changes.map((c) => [c.item, c.op])).toEqual([
    [
      '~/code/work/api',
      { kind: 'git-clone', remote: 'r/api', dir: '~/code/work/api', branch: null, trust: true },
    ],
  ]);
});

test('workspaces: a repo whose name is .. fails the plan with the path error', async () => {
  const composed = await compose(
    repo({
      'layers/base/workspaces.yaml': "root: ~/code\nrepos:\n  - { name: '..', remote: r/up }\n",
    }),
    host,
  );
  await expect(plan(composed, new Map(), ['workspaces'])).rejects.toThrow(/^EINVAL: /);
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
  const changes = await plan(composed, observations, ['files']);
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
  const changes = await plan(composed, observations, ['git']);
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

test('brew casks that are not apps, such as fonts, install when missing and plan nothing once present', async () => {
  const composed = await compose(
    repo({
      'layers/base/packages.yaml':
        'brew:\n  casks: [font-hack-nerd-font, font-fira-code-nerd-font]\n',
    }),
    host,
  );
  const observations = new Map([
    captured('packages.brew', { casks: [{ name: 'font-hack-nerd-font' }], formulae: [], taps: [] }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew']);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      'font-fira-code-nerd-font',
      { kind: 'brew-cask', cask: 'font-fira-code-nerd-font', adopt: false },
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
    captured('packages.brew', { casks: [], formulae: [], taps: ['me/present'] }),
  ]);
  const changes = await plan(composed, observations, ['packages.brew']);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      'me/tools',
      { kind: 'brew-tap', tap: 'me/tools', url: 'https://example.com/tools.git' },
    ],
    ['install', 'me/plain', { kind: 'brew-tap', tap: 'me/plain' }],
  ]);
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
  const changes = await plan(composed, observations, ['files']);
  expect(
    changes.map((c) => [c.action, c.item, c.op?.kind === undefined ? c.op?.inputs : null]),
  ).toEqual([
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
  const install = await plan(composed, new Map([captured('handspike', { exists: false })]), [
    'handspike',
  ]);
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
    ),
  ).toEqual([]);
  const wrongMode = await plan(
    composed,
    new Map([captured('handspike', { exists: true, sha256: sha256('binary-v1'), mode: 0o4755 })]),
    ['handspike'],
  );
  expect(wrongMode.map((c) => c.action)).toEqual(['update']);
  // A link or a folder at the path is captured with no hash: the install is planned, and the formula
  // then reports the shape.
  const notAFile = await plan(composed, new Map([captured('handspike', { exists: true })]), [
    'handspike',
  ]);
  expect(notAFile.map((c) => c.action)).toEqual(['update']);
  const unbuilt = await plan(
    await compose(repo({}), host),
    new Map([captured('handspike', { exists: false })]),
    ['handspike'],
  );
  expect(unbuilt.map((c) => [c.action, c.op])).toEqual([['missing', undefined]]);
});
