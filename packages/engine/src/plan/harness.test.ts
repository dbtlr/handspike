import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { expect, test } from 'vite-plus/test';

import { skillHash } from '../agents/content.js';
import type { CaptureOutcome } from '../capture/types.js';
import type { Host } from '../fleet/schema.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { installerTool } from '../formulas/installer.js';
import { skillsFolder } from '../formulas/skillfolder.js';
import { skillsCliSkill, skillsLatest } from '../formulas/skills.js';
import { compose } from '../layers/compose.js';
import { plan } from './index.js';
import { planRun } from './run.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'handspike-harness-'));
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

const harness = (
  provider: string,
  over: Record<string, unknown> = {},
): [string, CaptureOutcome] => [
  provider,
  {
    provider,
    status: 'captured',
    summary: '',
    data: {
      version: '1.0',
      settings: { values: {} },
      instructions: { exists: false, path: '' },
      skills: [],
      marketplaces: {},
      plugins: {},
      mcpServers: {},
      extras: { cliOnPath: true },
      ...over,
    },
  },
];

test('Claude Code is installed with its native installer when it is missing', async () => {
  const changes = await plan(await compose(repo({}), host), new Map(), ['harness.claude']);
  expect(changes[0]?.op).toEqual(operation(installerTool, { tool: 'claude' }));
});

test('declared marketplaces, plugins, and MCP servers become harness CLI runs, marketplaces first', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/plugins.yaml':
        'marketplaces:\n  m: { source: github, repo: o/m }\nplugins:\n  "p@m": {}\n',
      'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp, args: [--ro] }\n',
      'layers/base/harnesses/codex/mcp.yaml':
        'db: { command: db-mcp, args: [--ro], env: { MODE: ro } }\nweb: { url: https://x/mcp }\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.claude'), harness('harness.codex')]),
    ['harness.claude', 'harness.codex'],
  );
  expect(
    changes.map((c) =>
      c.op?.kind === 'harness-cli' ? [c.op.program, ...c.op.launcher, ...c.op.args] : c.op?.kind,
    ),
  ).toEqual([
    ['claude', 'plugin', 'marketplace', 'add', 'o/m', '--scope', 'user'],
    ['claude', 'plugin', 'install', 'p@m', '--scope', 'user'],
    ['claude', 'mcp', 'add-json', 'db', '{"command":"db-mcp","args":["--ro"]}', '--scope', 'user'],
    ['codex', 'mise', 'exec', '--', 'mcp', 'add', 'db', '--env', 'MODE=ro', '--', 'db-mcp', '--ro'],
    ['codex', 'mise', 'exec', '--', 'mcp', 'add', 'web', '--url', 'https://x/mcp'],
  ]);
});

test('an MCP server matches when its declared keys match, whatever the harness added', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp }\n' }),
    host,
  );
  const observations = new Map([
    harness('harness.claude', {
      mcpServers: { db: { type: 'stdio', command: 'db-mcp', args: [], env: {} } },
    }),
  ]);
  expect(await plan(composed, observations, ['harness.claude'])).toEqual([]);
});

test('a changed MCP server is removed, then added as declared', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp }\n' }),
    host,
  );
  const observations = new Map([
    harness('harness.claude', { mcpServers: { db: { command: 'old' } } }),
  ]);
  const changes = await plan(composed, observations, ['harness.claude']);
  expect(
    changes.map((c) => (c.op?.kind === 'harness-cli' ? c.op.args.slice(0, 2).join(' ') : '')),
  ).toEqual(['mcp remove', 'mcp add-json']);
});

test('settings with an op:// secret are planned but not applied yet', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/settings.yaml':
        'env:\n  TOKEN: op://Private/x/token\n  MODE: fast\n',
    }),
    host,
  );
  const changes = await plan(composed, new Map([harness('harness.claude')]), ['harness.claude']);
  expect(changes.map((c) => [c.item, c.op?.kind ?? null])).toEqual([
    ['settings.env.TOKEN', null],
    ['settings.env.MODE', 'merge-settings'],
  ]);
});

test('rules compile into each harness instructions file and skills install into its folder, by target', async () => {
  const composed = await compose(
    repo({
      'agents/rules/00-head.md': '---\norder: 0\n---\n# Head\n',
      'agents/rules/50-claude.md':
        '---\norder: 50\ntargets:\n  harnesses: [claude-code]\n---\nClaude only.\n',
      'agents/rules/20-runner.md':
        '---\norder: 20\ntargets:\n  tags: [agent-runner]\n---\nRunners only.\n',
      'agents/skills/deploy/SKILL.md': '---\nname: deploy\n---\n',
      'agents/skills/shape/SKILL.md': '---\ntargets:\n  tags: [agent-runner]\nname: shape\n---\n',
    }),
    { ...host, tags: ['agent-runner'] },
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.claude'), harness('harness.codex')]),
    ['harness.claude', 'harness.codex'],
  );
  expect(changes.map((c) => [c.provider, c.item, c.op?.kind ?? c.op?.formula])).toEqual([
    ['harness.claude', '~/.claude/CLAUDE.md', 'write-file'],
    ['harness.claude', 'skill deploy', 'skills.folder'],
    ['harness.claude', 'skill shape', 'skills.folder'],
    ['harness.codex', '~/.codex/AGENTS.md', 'write-file'],
    ['harness.codex', 'skill deploy', 'skills.folder'],
    ['harness.codex', 'skill shape', 'skills.folder'],
  ]);
  expect(changes[0]?.file?.after).toBe('# Head\n\nRunners only.\n\nClaude only.\n');
  expect(changes[3]?.file?.after).toBe('# Head\n\nRunners only.\n');
  expect(changes[5]?.op).toEqual(
    operation(skillsFolder, {
      state: 'present',
      dir: '~/.codex/skills/shape',
      name: 'shape',
      files: { 'SKILL.md': Buffer.from('---\nname: shape\n---\n').toString('base64') },
    }),
  );

  const untagged = await compose(
    repo({ 'agents/skills/shape/SKILL.md': '---\ntargets:\n  tags: [agent-runner]\n---\n' }),
    host,
  );
  expect(await plan(untagged, new Map([harness('harness.claude')]), ['harness.claude'])).toEqual(
    [],
  );
});

test('an installed repo skill matches when its folder holds the rendered files', async () => {
  const composed = await compose(
    repo({ 'agents/skills/shape/SKILL.md': '---\ntargets:\n  harnesses: [claude]\n---\nbody\n' }),
    host,
  );
  const skill = composed.agents.skills[0];
  const installed = {
    name: 'shape',
    path: '~/.claude/skills/shape',
    linkTo: null,
    sha256: skill ? skillHash(skill) : '',
    description: null,
    managed: true,
  };
  expect(
    await plan(composed, new Map([harness('harness.claude', { skills: [installed] })]), [
      'harness.claude',
    ]),
  ).toEqual([]);

  // The same files without handspike's marker are reinstalled once, so a later removal can recognize the folder.
  const unmarked = await plan(
    composed,
    new Map([harness('harness.claude', { skills: [{ ...installed, managed: false }] })]),
    ['harness.claude'],
  );
  expect(unmarked.map((c) => [c.action, c.item, (c.op as Operation | undefined)?.formula])).toEqual(
    [['update', 'skill shape', 'skills.folder']],
  );
});

test('a skill handspike installed that agents/skills no longer gives this harness is removed; an unmarked one is left unmanaged', async () => {
  const composed = await compose(
    repo({ 'agents/skills/codex-only/SKILL.md': '---\ntargets:\n  harnesses: [codex]\n---\n' }),
    host,
  );
  const skill = (name: string, managed: boolean) => ({
    name,
    path: `~/.claude/skills/${name}`,
    linkTo: null,
    sha256: 'x',
    description: null,
    managed,
  });
  const skills = [skill('deleted', true), skill('codex-only', true), skill('by-hand', false)];
  const changes = await plan(composed, new Map([harness('harness.claude', { skills })]), [
    'harness.claude',
  ]);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'remove',
      'skill deleted',
      operation(skillsFolder, {
        state: 'absent',
        name: 'deleted',
        dir: '~/.claude/skills/deleted',
      }),
    ],
    [
      'remove',
      'skill codex-only',
      operation(skillsFolder, {
        state: 'absent',
        name: 'codex-only',
        dir: '~/.claude/skills/codex-only',
      }),
    ],
    ['unmanaged', 'skill by-hand', undefined],
  ]);
});

test('a repo skill replaces a skills CLI copy of the same name, removed once before either harness installs', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    host,
  );
  const cliCopy = {
    name: 'grilling',
    path: '~/.claude/skills/grilling',
    linkTo: '~/.agents/skills/grilling',
    sha256: 'x',
    description: null,
  };
  const observations = new Map<string, CaptureOutcome>([
    [
      'skills',
      {
        provider: 'skills',
        status: 'captured',
        summary: '',
        data: { installed: { grilling: { source: 'o/skills' } } },
      },
    ],
    harness('harness.claude', { skills: [cliCopy] }),
    harness('harness.codex', {
      skills: [{ ...cliCopy, path: '~/.agents/skills/grilling', linkTo: null }],
    }),
  ]);
  const changes = await plan(composed, observations, ['skills', 'harness.claude', 'harness.codex']);
  expect(
    changes.map((c) => [c.provider, c.action, (c.op as Operation | undefined)?.formula]),
  ).toEqual([
    ['harness.claude', 'convert', 'skills.cli-skill'],
    ['harness.claude', 'update', 'skills.folder'],
    ['harness.codex', 'convert', 'skills.cli-skill'],
    ['harness.codex', 'install', 'skills.folder'],
  ]);
  // The one removal runs first, and each harness's folder requires it.
  const removal = 'skills.cli-skill:grilling';
  expect(planRun(changes).map((op) => [op.id, op.requires])).toEqual([
    [removal, []],
    ['skills.folder:~/.claude/skills/grilling', [removal]],
    ['skills.folder:~/.codex/skills/grilling', [removal]],
  ]);
});

test('a layer that still holds a skill or an instructions file is rejected', async () => {
  await expect(
    compose(repo({ 'layers/base/harnesses/skills/x/SKILL.md': '' }), host),
  ).rejects.toThrow();
  await expect(
    compose(repo({ 'layers/base/harnesses/claude/CLAUDE.md': '' }), host),
  ).rejects.toThrow();
});

test('upstream skill updates are planned as skills update', async () => {
  const composed = await compose(
    repo({ 'layers/base/skills.yaml': 'install:\n  - { name: grilling, source: a/b }\n' }),
    host,
  );
  const observations = new Map<string, CaptureOutcome>([
    [
      'skills',
      {
        provider: 'skills',
        status: 'captured',
        summary: '',
        data: { installed: { grilling: { source: 'a/b' } }, updates: true },
      },
    ],
    ...['harness.claude', 'harness.codex'].map((p) =>
      harness(p, {
        skills: [{ name: 'grilling', path: '', linkTo: null, sha256: 'h', description: null }],
      }),
    ),
  ]);
  const changes = await plan(composed, observations, ['skills']);
  expect(changes.map((c) => c.op)).toEqual([
    operation(skillsLatest, { skills: ['grilling'] }, [
      'mise.tool:npm:skills',
      'skills.cli-skill:grilling',
    ]),
  ]);
  // The skill is installed from its source for both harnesses, so its operation is not in the run.
  expect(changes.map((c) => c.satisfied)).toEqual([['skills.cli-skill:grilling']]);
});

test('a rule can target roles, and an empty settings map the harness left behind is not unmanaged', async () => {
  const composed = await compose(
    repo({ 'agents/rules/a.md': '---\norder: 1\ntargets:\n  roles: [team]\n---\nTeam only.\n' }),
    { ...host, roles: ['team'] },
  );
  const observations = new Map([
    harness('harness.claude', { settings: { values: { enabledPlugins: {}, hooks: [] } } }),
  ]);
  const changes = await plan(composed, observations, ['harness.claude']);
  expect(changes.map((c) => [c.action, c.item, c.file?.after])).toEqual([
    ['install', '~/.claude/CLAUDE.md', 'Team only.\n'],
  ]);
  expect(
    await plan(
      await compose(
        repo({ 'agents/rules/a.md': '---\norder: 1\ntargets:\n  roles: [team]\n---\nx\n' }),
        host,
      ),
      new Map([harness('harness.claude')]),
      ['harness.claude'],
    ),
  ).toEqual([]);
});

test('grok and agy add MCP servers with their own flags; OpenCode servers merge into opencode.json', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/grok/mcp.yaml':
        'db: { command: db-mcp, args: [-y], env: { MODE: ro } }\nweb: { url: https://x/mcp, headers: { Authorization: op://v/i/f } }\ndocs: { url: https://d/mcp }\n',
      'layers/base/harnesses/antigravity/mcp.yaml':
        'db: { command: db-mcp, args: [-y], env: { MODE: ro } }\ndocs: { serverUrl: https://d/mcp, headers: { X-Key: k } }\n',
      'layers/base/harnesses/opencode/mcp.yaml': 'db: { type: local, command: [db-mcp, -y] }\n',
    }),
    { ...host, harnesses: ['opencode', 'grok', 'antigravity'] },
  );
  const providers = ['harness.opencode', 'harness.grok', 'harness.antigravity'];
  const changes = await plan(composed, new Map(providers.map((p) => harness(p))), providers);
  expect(
    changes.map((c) =>
      c.op?.kind === 'harness-cli' ? [c.op.program, ...c.op.args] : (c.op ?? c.detail),
    ),
  ).toEqual([
    {
      kind: 'merge-settings',
      path: '~/.config/opencode/opencode.json',
      format: 'json',
      set: [{ key: ['mcp', 'servers', 'db'], value: { type: 'local', command: ['db-mcp', '-y'] } }],
    },
    ['grok', 'mcp', 'add', '--scope', 'user', '--env', 'MODE=ro', 'db', '--', 'db-mcp', '-y'],
    'MCP server uses an op:// secret; handspike cannot deliver that secret yet',
    ['grok', 'mcp', 'add', '--scope', 'user', 'docs', 'https://d/mcp'],
    ['agy', 'mcp', 'add', '--env', 'MODE=ro', 'db', '--', 'db-mcp', '-y'],
    ['agy', 'mcp', 'add', '--header', 'X-Key: k', 'docs', 'https://d/mcp'],
  ]);
});

test('a plugin declared for a harness whose plugins handspike does not drive is reported, not run', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/grok/plugins.yaml': 'plugins:\n  deploy-tools: {}\n' }),
    { ...host, harnesses: ['grok'] },
  );
  const changes = await plan(composed, new Map([harness('harness.grok')]), ['harness.grok']);
  expect(changes.map((c) => [c.item, c.detail, c.op])).toEqual([
    ['deploy-tools', 'handspike does not install Grok Build plugins yet', undefined],
  ]);
});

test('a skills CLI skill installs only into the harnesses that do not have it yet', async () => {
  const composed = await compose(
    repo({ 'layers/base/skills.yaml': 'install:\n  - { name: wfa, source: o/skills }\n' }),
    { ...host, harnesses: ['claude', 'grok'] },
  );
  const skill = {
    name: 'wfa',
    path: '~/.claude/skills/wfa',
    linkTo: '~/.agents/skills/wfa',
    sha256: 'x',
    description: null,
  };
  const observations = new Map([
    [
      'skills',
      {
        provider: 'skills',
        status: 'captured',
        summary: '',
        data: { installed: { wfa: { source: 'o/skills' } } },
      },
    ] as [string, CaptureOutcome],
    harness('harness.claude', { skills: [skill] }),
    harness('harness.grok'),
  ]);
  const changes = await plan(composed, observations, ['skills']);
  expect(changes.map((c) => [c.action, c.item, c.op])).toEqual([
    [
      'install',
      'wfa',
      operation(
        skillsCliSkill,
        { state: 'present', source: 'o/skills', skill: 'wfa', agents: ['claude-code', 'grok'] },
        ['mise.tool:npm:skills'],
      ),
    ],
  ]);
});

test('the settings Claude Code writes when handspike installs plugins are not unmanaged', async () => {
  const composed = await compose(repo({}), host);
  const values = {
    enabledPlugins: { 'p@m': true },
    extraKnownMarketplaces: { m: { source: { source: 'directory', path: '~/m' } } },
  };
  const changes = await plan(
    composed,
    new Map([harness('harness.claude', { settings: { values } })]),
    ['harness.claude'],
  );
  expect(changes.filter((c) => c.action === 'unmanaged')).toEqual([]);
});

/** The skills provider, as captured when the skills CLI holds `names`. */
const cliHolds = (...names: string[]): [string, CaptureOutcome] => [
  'skills',
  {
    provider: 'skills',
    status: 'captured',
    summary: '',
    data: { installed: Object.fromEntries(names.map((n) => [n, { source: 'o/skills' }])) },
  },
];

test('a skill folder still gets its operation when the removal of the CLI copy would clear it', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['claude'] },
  );
  const skill = composed.agents.skills[0];
  const mine = {
    name: 'grilling',
    path: '~/.claude/skills/grilling',
    linkTo: null,
    sha256: skill ? skillHash(skill) : '',
    description: null,
    managed: true,
  };
  const observations = new Map([
    cliHolds('grilling'),
    harness('harness.claude', { skills: [mine] }),
  ]);
  const changes = await plan(composed, observations, ['harness.claude']);
  // Equal to the repo copy, and it would be skipped, but the removal clears every agent's folder.
  expect(changes.map((c) => (c.op as Operation | undefined)?.id)).toEqual([
    'skills.cli-skill:grilling',
    'skills.folder:~/.claude/skills/grilling',
  ]);
  // Without the CLI copy, the same folder holds and nothing is planned.
  expect(
    await plan(composed, new Map([harness('harness.claude', { skills: [mine] })]), [
      'harness.claude',
    ]),
  ).toEqual([]);
});

test('removing a CLI skill is refused when another harness that installs the repo skill is not selected', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    host,
  );
  const observations = new Map([
    cliHolds('grilling'),
    harness('harness.claude'),
    harness('harness.codex'),
  ]);
  await expect(plan(composed, observations, ['skills', 'harness.claude'])).rejects.toThrow(
    /grilling.*harness\.codex/,
  );
  // Selecting every harness that installs it, or none at all, is not refused.
  expect(
    (await plan(composed, observations, ['harness.claude', 'harness.codex'])).length,
  ).toBeGreaterThan(0);
  expect((await plan(composed, observations)).length).toBeGreaterThan(0);
  // A harness the host does not list installs nothing, so leaving it out is fine.
  const claudeOnly = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['claude'] },
  );
  expect(
    (
      await plan(claudeOnly, new Map([cliHolds('grilling'), harness('harness.claude')]), [
        'harness.claude',
      ])
    ).length,
  ).toBeGreaterThan(0);
});

test('a CLI skill requires the skills CLI in mise, and a planner that finds it already installed says so', async () => {
  const composed = await compose(
    repo({ 'layers/base/skills.yaml': 'install:\n  - { name: wfa, source: o/skills }\n' }),
    { ...host, harnesses: ['claude'] },
  );
  const installed = captured('mise', {
    config: { exists: false },
    tools: { 'npm:skills': [{ requested: 'latest', version: '1.9.0', installed: true }] },
  });
  const [change] = await plan(composed, new Map([installed]), ['skills']);
  expect((change?.op as Operation | undefined)?.requires).toEqual(['mise.tool:npm:skills']);
  expect(change?.satisfied).toEqual(['mise.tool:npm:skills']);
  // Behind its latest release, mise's own planner upgrades it, so the run holds the operation.
  const behind = captured('mise', {
    config: { exists: false },
    tools: { 'npm:skills': [{ requested: 'latest', version: '1.8.0', installed: true }] },
    outdated: { 'npm:skills': { current: '1.8.0', latest: '1.9.0' } },
  });
  const [again] = await plan(composed, new Map([behind]), ['skills']);
  expect(again?.satisfied).toEqual([]);
});

test('removing a CLI copy needs no mise tool when no layer declares a CLI skill', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['claude'] },
  );
  const changes = await plan(composed, new Map([cliHolds('grilling'), harness('harness.claude')]), [
    'harness.claude',
  ]);
  expect((changes[0]?.op as Operation | undefined)?.requires).toEqual([]);
  expect(planRun(changes).map((op) => op.id)).toEqual([
    'skills.cli-skill:grilling',
    'skills.folder:~/.claude/skills/grilling',
  ]);
});
