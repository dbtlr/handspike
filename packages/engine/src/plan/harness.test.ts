import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { makeScratchDirectory } from '@handspike/testing/scratch.js';
import { expect, test } from 'vite-plus/test';

import { skillHash } from '../agents/content.js';
import { capture } from '../capture/run.js';
import type { CaptureOutcome } from '../capture/types.js';
import { scriptedExecutor } from '../executor/scripted.js';
import type { Host } from '../fleet/schema.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { runOperations } from '../formula/run.js';
import { filesFile } from '../formulas/files.js';
import { harnessEntry } from '../formulas/harness.js';
import type { EntryInputs } from '../formulas/harness.js';
import { builtInFormulas } from '../formulas/index.js';
import { installerTool } from '../formulas/installer.js';
import { settingsKey } from '../formulas/settings.js';
import { skillsFolder } from '../formulas/skillfolder.js';
import { skillsCliSkill, skillsLatest } from '../formulas/skills.js';
import { harnessProvider } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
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
  grants: [],
};

/** The home folder of the Node a test plans for. */
const nodeHome = '/home/user';

function repo(files: Record<string, string>): string {
  const dir = makeScratchDirectory('harness');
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
  const changes = await plan(
    await compose(repo({}), host),
    new Map(),
    ['harness.claude'],
    nodeHome,
  );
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
    nodeHome,
  );
  expect(
    changes.map((c) => {
      const i = (c.op as Operation).inputs as EntryInputs;
      // The operation carries the arguments, built from the declaration as written.
      return [i.harness, i.section, i.key, ...i.add];
    }),
  ).toEqual([
    ['claude', 'marketplaces', 'm', 'plugin', 'marketplace', 'add', 'o/m', '--scope', 'user'],
    ['claude', 'plugins', 'p@m', 'plugin', 'install', 'p@m', '--scope', 'user'],
    [
      'claude',
      'mcpServers',
      'db',
      'mcp',
      'add-json',
      'db',
      '{"command":"db-mcp","args":["--ro"]}',
      '--scope',
      'user',
    ],
    ['codex', 'mcpServers', 'db', 'mcp', 'add', 'db', '--env', 'MODE=ro', '--', 'db-mcp', '--ro'],
    ['codex', 'mcpServers', 'web', 'mcp', 'add', 'web', '--url', 'https://x/mcp'],
  ]);
  // Each entry requires its harness's install, which the planner found already done; a plugin also
  // requires its marketplace, which is in the run.
  const ops = changes.map((c) => c.op as Operation);
  expect(ops.map((op) => op.requires)).toEqual([
    ['installer.tool:claude'],
    ['installer.tool:claude', 'harness.entry:claude/marketplaces/m'],
    ['installer.tool:claude'],
    ['mise.tool:codex'],
    ['mise.tool:codex'],
  ]);
  expect(changes.map((c) => c.satisfied)).toEqual([
    ['installer.tool:claude'],
    ['installer.tool:claude'],
    ['installer.tool:claude'],
    ['mise.tool:codex'],
    ['mise.tool:codex'],
  ]);
  expect(planRun(changes).map((op) => op.id)).toEqual([
    'harness.entry:claude/marketplaces/m',
    'harness.entry:claude/plugins/p@m',
    'harness.entry:claude/mcpServers/db',
    'harness.entry:codex/mcpServers/db',
    'harness.entry:codex/mcpServers/web',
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
  expect(await plan(composed, observations, ['harness.claude'], nodeHome)).toEqual([]);
});

test('a changed MCP server is one operation that removes it, then adds it as declared', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp }\n' }),
    host,
  );
  const observations = new Map([
    harness('harness.claude', { mcpServers: { db: { command: 'old' } } }),
  ]);
  const changes = await plan(composed, observations, ['harness.claude'], nodeHome);
  expect(changes.map((c) => (c.op as Operation).inputs)).toEqual([
    {
      harness: 'claude',
      section: 'mcpServers',
      key: 'db',
      declared: { command: 'db-mcp' },
      add: ['mcp', 'add-json', 'db', '{"command":"db-mcp"}', '--scope', 'user'],
      remove: ['mcp', 'remove', 'db', '--scope', 'user'],
    },
  ]);
});

test('settings with an op:// secret are planned but not applied yet', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/settings.yaml':
        'env:\n  TOKEN: op://Private/x/token\n  MODE: fast\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.claude')]),
    ['harness.claude'],
    nodeHome,
  );
  expect(changes.map((c) => [c.item, c.op?.formula ?? null])).toEqual([
    ['settings.env.TOKEN', null],
    ['settings.env.MODE', 'settings.key'],
  ]);
  expect((changes[1]!.op as Operation).inputs).toEqual({
    path: '~/.claude/settings.json',
    format: 'json',
    key: ['env', 'MODE'],
    value: 'fast',
  });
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
    nodeHome,
  );
  expect(changes.map((c) => [c.provider, c.item, (c.op as Operation).formula])).toEqual([
    ['harness.claude', '~/.claude/CLAUDE.md', 'files.file'],
    ['harness.claude', 'skill deploy', 'skills.folder'],
    ['harness.claude', 'skill shape', 'skills.folder'],
    ['harness.codex', '~/.codex/AGENTS.md', 'files.file'],
    ['harness.codex', 'skill deploy', 'skills.folder'],
    ['harness.codex', 'skill shape', 'skills.folder'],
  ]);
  expect(changes[0]?.file?.after).toBe('# Head\n\nRunners only.\n\nClaude only.\n');
  expect(changes[0]?.op).toEqual(
    operation(filesFile, {
      path: '~/.claude/CLAUDE.md',
      content: '# Head\n\nRunners only.\n\nClaude only.\n',
      replaces: null,
    }),
  );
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
  expect(
    await plan(untagged, new Map([harness('harness.claude')]), ['harness.claude'], nodeHome),
  ).toEqual([]);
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
    await plan(
      composed,
      new Map([harness('harness.claude', { skills: [installed] })]),
      ['harness.claude'],
      nodeHome,
    ),
  ).toEqual([]);

  // The same files without handspike's marker are reinstalled once, so a later removal can recognize the folder.
  const unmarked = await plan(
    composed,
    new Map([harness('harness.claude', { skills: [{ ...installed, managed: false }] })]),
    ['harness.claude'],
    nodeHome,
  );
  expect(unmarked.map((c) => [c.action, c.item, c.op?.formula])).toEqual([
    ['update', 'skill shape', 'skills.folder'],
  ]);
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
  const changes = await plan(
    composed,
    new Map([harness('harness.claude', { skills })]),
    ['harness.claude'],
    nodeHome,
  );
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
  const changes = await plan(
    composed,
    observations,
    ['skills', 'harness.claude', 'harness.codex'],
    nodeHome,
  );
  expect(changes.map((c) => [c.provider, c.action, c.op?.formula])).toEqual([
    ['harness.claude', 'convert', 'skills.cli-skill'],
    ['harness.claude', 'update', 'skills.folder'],
    ['harness.codex', 'install', 'skills.folder'],
  ]);
  // The removal is shown once, as the run carries it out once; it runs first, and each harness's folder requires it.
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
        data: { installed: { grilling: { source: 'a/b' } }, outdated: ['grilling'] },
      },
    ],
    ...['harness.claude', 'harness.codex'].map((p) =>
      harness(p, {
        skills: [{ name: 'grilling', path: '', linkTo: null, sha256: 'h', description: null }],
      }),
    ),
  ]);
  const changes = await plan(composed, observations, ['skills'], nodeHome);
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
  const changes = await plan(composed, observations, ['harness.claude'], nodeHome);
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
      nodeHome,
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
  const changes = await plan(
    composed,
    new Map(providers.map((p) => harness(p))),
    providers,
    nodeHome,
  );
  expect(
    changes.map((c) => {
      const op = c.op;
      if (op === undefined) {
        return c.detail;
      }
      return op.formula === harnessEntry.name
        ? [op.formula, (op.inputs as EntryInputs).add]
        : [op.formula, op.inputs];
    }),
  ).toEqual([
    [
      'settings.key',
      {
        path: '~/.config/opencode/opencode.json',
        format: 'json',
        key: ['mcp', 'servers', 'db'],
        value: { type: 'local', command: ['db-mcp', '-y'] },
      },
    ],
    [
      'harness.entry',
      ['mcp', 'add', '--scope', 'user', '--env', 'MODE=ro', 'db', '--', 'db-mcp', '-y'],
    ],
    'MCP server uses an op:// secret; handspike cannot deliver that secret yet',
    ['harness.entry', ['mcp', 'add', '--scope', 'user', 'docs', 'https://d/mcp']],
    ['harness.entry', ['mcp', 'add', '--env', 'MODE=ro', 'db', '--', 'db-mcp', '-y']],
    ['harness.entry', ['mcp', 'add', '--header', 'X-Key: k', 'docs', 'https://d/mcp']],
  ]);
});

test('a plugin declared for a harness whose plugins handspike does not drive is reported, not run', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/grok/plugins.yaml': 'plugins:\n  deploy-tools: {}\n' }),
    { ...host, harnesses: ['grok'] },
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.grok')]),
    ['harness.grok'],
    nodeHome,
  );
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
  const changes = await plan(composed, observations, ['skills'], nodeHome);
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
    nodeHome,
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
  const changes = await plan(composed, observations, ['harness.claude'], nodeHome);
  // Equal to the repo copy, and it would be skipped, but the removal clears every agent's folder.
  expect(changes.map((c) => c.op?.id)).toEqual([
    'skills.cli-skill:grilling',
    'skills.folder:~/.claude/skills/grilling',
  ]);
  // Without the CLI copy, the same folder holds and nothing is planned.
  expect(
    await plan(
      composed,
      new Map([harness('harness.claude', { skills: [mine] })]),
      ['harness.claude'],
      nodeHome,
    ),
  ).toEqual([]);
});

test('a Codex skill folder that holds is not planned again, since the CLI removal never clears ~/.codex/skills', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['codex'] },
  );
  const skill = composed.agents.skills[0];
  const mine = {
    name: 'grilling',
    path: '~/.codex/skills/grilling',
    linkTo: null,
    sha256: skill ? skillHash(skill) : '',
    description: null,
    managed: true,
  };
  const changes = await plan(
    composed,
    new Map([cliHolds('grilling'), harness('harness.codex', { skills: [mine] })]),
    ['harness.codex'],
    nodeHome,
  );
  expect(changes.map((c) => c.op?.id)).toEqual(['skills.cli-skill:grilling']);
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
  await expect(
    plan(composed, observations, ['skills', 'harness.claude'], nodeHome),
  ).rejects.toThrow(/grilling.*harness\.codex/);
  // Selecting every harness that installs it, or none at all, is not refused.
  expect(
    (await plan(composed, observations, ['harness.claude', 'harness.codex'], nodeHome)).length,
  ).toBeGreaterThan(0);
  expect((await plan(composed, observations, undefined, nodeHome)).length).toBeGreaterThan(0);
  // A harness the host does not list installs nothing, so leaving it out is fine.
  const claudeOnly = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['claude'] },
  );
  expect(
    (
      await plan(
        claudeOnly,
        new Map([cliHolds('grilling'), harness('harness.claude')]),
        ['harness.claude'],
        nodeHome,
      )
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
  const [change] = await plan(composed, new Map([installed]), ['skills'], nodeHome);
  expect(change?.op?.requires).toEqual(['mise.tool:npm:skills']);
  expect(change?.satisfied).toEqual(['mise.tool:npm:skills']);
  // Behind its latest release, mise's own planner upgrades it, so the run holds the operation.
  const behind = captured('mise', {
    config: { exists: false },
    tools: { 'npm:skills': [{ requested: 'latest', version: '1.8.0', installed: true }] },
    outdated: { 'npm:skills': { current: '1.8.0', latest: '1.9.0' } },
  });
  const [again] = await plan(composed, new Map([behind]), ['skills'], nodeHome);
  expect(again?.satisfied).toEqual([]);
});

test('removing a CLI copy needs no mise tool when no layer declares a CLI skill', async () => {
  const composed = await compose(
    repo({ 'agents/skills/grilling/SKILL.md': '---\nname: grilling\n---\nmine\n' }),
    { ...host, harnesses: ['claude'] },
  );
  const changes = await plan(
    composed,
    new Map([cliHolds('grilling'), harness('harness.claude')]),
    ['harness.claude'],
    nodeHome,
  );
  expect(changes[0]?.op?.requires).toEqual([]);
  expect(planRun(changes).map((op) => op.id)).toEqual([
    'skills.cli-skill:grilling',
    'skills.folder:~/.claude/skills/grilling',
  ]);
});

test('an entry that waits on its harness install requires it, and the planner does not call it done', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp }\n',
      'layers/base/harnesses/codex/mcp.yaml': 'db: { command: db-mcp }\n',
    }),
    host,
  );
  const missing = (provider: string) => harness(provider, { version: null, extras: {} });
  const changes = await plan(
    composed,
    new Map([missing('harness.claude'), missing('harness.codex')]),
    ['harness.claude', 'harness.codex'],
    nodeHome,
  );
  const entries = changes.filter((c) => c.op?.formula === 'harness.entry');
  expect(entries.map((c) => [(c.op as Operation).requires, c.satisfied])).toEqual([
    [['installer.tool:claude'], []],
    [['mise.tool:codex'], []],
  ]);
  // The install operations are in the run, ahead of the entries that wait on them.
  // The mise planner is not selected here, so what mise.tool:codex requires of it is dropped.
  const ids = planRun(changes, ['harness.claude', 'harness.codex']).map((op) => op.id);
  expect(ids.indexOf('installer.tool:claude')).toBeLessThan(
    ids.indexOf('harness.entry:claude/mcpServers/db'),
  );
  expect(ids.indexOf('mise.tool:codex')).toBeLessThan(
    ids.indexOf('harness.entry:codex/mcpServers/db'),
  );
});

test('a plugin requires its marketplace when that is already there, and reports it true', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/plugins.yaml':
        'marketplaces:\n  m: { source: github, repo: o/m }\nplugins:\n  "p@m": {}\n  "q@elsewhere": {}\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([
      harness('harness.claude', { marketplaces: { m: { source: 'github', repo: 'o/m' } } }),
    ]),
    ['harness.claude'],
    nodeHome,
  );
  expect(
    changes.map((c) => [(c.op as Operation).id, (c.op as Operation).requires, c.satisfied]),
  ).toEqual([
    [
      'harness.entry:claude/plugins/p@m',
      ['installer.tool:claude', 'harness.entry:claude/marketplaces/m'],
      ['installer.tool:claude', 'harness.entry:claude/marketplaces/m'],
    ],
    // A marketplace nobody here declares is not waited on.
    [
      'harness.entry:claude/plugins/q@elsewhere',
      ['installer.tool:claude'],
      ['installer.tool:claude'],
    ],
  ]);
  expect(planRun(changes).map((op) => [op.id, op.requires])).toEqual([
    ['harness.entry:claude/plugins/p@m', []],
    ['harness.entry:claude/plugins/q@elsewhere', []],
  ]);
});

test('a secret the capture shows by its fingerprint plans nothing when unchanged, and an update when changed', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/mcp.yaml':
        'db: { command: db-mcp, env: { API_TOKEN: example-token-value } }\n',
      'layers/base/harnesses/claude/settings.yaml': 'env:\n  API_TOKEN: example-token-value\n',
    }),
    host,
  );
  // The capture's fingerprint of example-token-value, and of another value.
  const observed = (fingerprint: string) =>
    new Map([
      harness('harness.claude', {
        settings: { values: { env: { API_TOKEN: `<redacted ${fingerprint}>` } } },
        mcpServers: {
          db: { command: 'db-mcp', env: { API_TOKEN: `<redacted ${fingerprint}>` } },
        },
      }),
    ]);
  expect(await plan(composed, observed('2d384003'), ['harness.claude'], nodeHome)).toEqual([]);
  const changed = await plan(composed, observed('00000000'), ['harness.claude'], nodeHome);
  expect(changed.map((c) => [c.action, c.op?.id])).toEqual([
    ['update', 'settings.key:["~/.claude/settings.json",["env","API_TOKEN"]]'],
    ['update', 'harness.entry:claude/mcpServers/db'],
  ]);
  expect(JSON.stringify(changed.map((c) => [c.item, c.detail]))).not.toContain(
    'example-token-value',
  );
});

test('an instructions file that differs is replaced only while it holds what the plan read', async () => {
  const composed = await compose(
    repo({ 'agents/rules/a.md': '---\norder: 1\n---\nRule.\n' }),
    host,
  );
  const observations = new Map([
    harness('harness.claude', {
      instructions: { exists: true, path: '~/.claude/CLAUDE.md', sha256: 'abc', content: 'old' },
    }),
  ]);
  const [change] = await plan(composed, observations, ['harness.claude'], nodeHome);
  expect(change?.action).toBe('update');
  expect((change!.op as Operation).inputs).toMatchObject({ replaces: 'abc' });
});

test('a declared setting that is a secret is not shown in the change detail', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/settings.yaml': 'env:\n  API_TOKEN: example-token-value\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.claude')]),
    ['harness.claude'],
    nodeHome,
  );
  expect(changes.map((c) => (c.op as Operation).formula)).toEqual(['settings.key']);
  expect(JSON.stringify(changes.map((c) => [c.item, c.detail]))).not.toContain(
    'example-token-value',
  );
});

test('a setting inside an MCP server the same harness merges as a whole is a planning error', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/opencode/mcp.yaml': 'db: { type: local, command: [db-mcp] }\n',
      'layers/base/harnesses/opencode/settings.yaml':
        'mcp:\n  servers:\n    db:\n      timeout: 5\n',
    }),
    { ...host, harnesses: ['opencode'] },
  );
  await expect(
    plan(composed, new Map([harness('harness.opencode')]), ['harness.opencode'], nodeHome),
  ).rejects.toThrow(/mcp\.servers\.db.*mcp\.servers\.db\.timeout/);
});

test('a run orders the instructions file, the shared settings, and the harness entries as hq did', async () => {
  const composed = await compose(
    repo({
      'agents/rules/a.md': '---\norder: 1\n---\nRule.\n',
      'layers/base/harnesses/claude/settings.yaml': 'model: opus\n',
      'layers/base/harnesses/claude/mcp.yaml': 'db: { command: db-mcp }\n',
    }),
    host,
  );
  const changes = await plan(
    composed,
    new Map([harness('harness.claude')]),
    ['harness.claude'],
    nodeHome,
  );
  expect(planRun(changes).map((op) => op.formula)).toEqual([
    filesFile.name,
    settingsKey.name,
    harnessEntry.name,
  ]);
});

test("a Codex skills folder linked to Claude Code's never lets the Codex removal delete what Claude Code holds", async () => {
  const composed = await compose(
    repo({
      'agents/skills/shape/SKILL.md':
        '---\ntargets:\n  harnesses: [claude]\nname: shape\n---\nbody\n',
    }),
    host,
  );
  const home = realpathSync(makeScratchDirectory('linked'));
  mkdirSync(join(home, '.claude/skills'), { recursive: true });
  mkdirSync(join(home, '.codex'));
  symlinkSync(join(home, '.claude/skills'), join(home, '.codex/skills'));
  const selected = ['harness.claude', 'harness.codex'];
  const rounds = [];
  for (let round = 0; round < 2; round++) {
    const observations = new Map<string, CaptureOutcome>();
    for (const adapter of adapters.filter((a) => host.harnesses.includes(a.name))) {
      const provider = harnessProvider(adapter);
      const outcome = await provider.capture({
        host,
        home,
        executor: scriptedExecutor(home),
        env: {},
        run: async () => undefined,
        workspaceRoot: '~/workspaces',
        files: [],
      } as never);
      observations.set(provider.id, { provider: provider.id, ...outcome });
    }
    const ops = planRun(await plan(composed, observations, selected, home), selected).filter(
      (op) => op.formula === skillsFolder.name,
    );
    const results = await runOperations(
      {
        executor: scriptedExecutor(home),
        formulas: builtInFormulas,
        backupDir: join(home, `backups-${round}`),
        secrets: [],
        starting: async () => {},
      },
      ops,
    );
    rounds.push(results.map((r) => [r.id, r.status]));
  }
  expect(rounds).toEqual([
    [['skills.folder:~/.claude/skills/shape', 'completed']],
    [['skills.folder:~/.codex/skills/shape', 'failed']],
  ]);
  expect(existsSync(join(home, '.claude/skills/shape/SKILL.md'))).toBe(true);
});

test('a declaration written in full under the home folder matches the captured ~/ value', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/mcp.yaml':
        'db: { command: /home/user/bin/db-mcp, args: [--root, /home/user/work] }\n',
      'layers/base/harnesses/claude/settings.yaml':
        'roots: [/home/user/a, /home/user/b]\nenv: { ROOT: /home/user/r }\n',
    }),
    host,
  );
  const observations = new Map([
    harness('harness.claude', {
      mcpServers: { db: { command: '~/bin/db-mcp', args: ['--root', '~/work'] } },
      settings: { values: { roots: ['~/a', '~/b'], env: { ROOT: '~/r' } } },
    }),
  ]);
  expect(await plan(composed, observations, ['harness.claude'], nodeHome)).toEqual([]);
});

test('a marketplace and a plugin declared with an absolute path under the home are not planned again when the live value matches', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/plugins.yaml':
        'marketplaces:\n  local: { source: directory, path: /home/user/plugins/local }\nplugins:\n  "p@local": { dir: /home/user/plugins/p }\n',
    }),
    host,
  );
  const live = new Map([
    harness('harness.claude', {
      marketplaces: { local: { source: 'directory', path: '~/plugins/local' } },
      plugins: { 'p@local': { dir: '~/plugins/p' } },
    }),
  ]);
  expect(await plan(composed, live, ['harness.claude'], nodeHome)).toEqual([]);
});

test('a ~/ declaration matches the captured ~/ value, and a changed one is still planned', async () => {
  const composed = await compose(
    repo({
      'layers/base/harnesses/claude/mcp.yaml': 'db: { command: ~/bin/db-mcp }\n',
      'layers/base/harnesses/claude/settings.yaml': 'roots: [~/a, ~/b]\n',
    }),
    host,
  );
  const same = new Map([
    harness('harness.claude', {
      mcpServers: { db: { command: '~/bin/db-mcp' } },
      settings: { values: { roots: ['~/a', '~/b'] } },
    }),
  ]);
  expect(await plan(composed, same, ['harness.claude'], nodeHome)).toEqual([]);
  const changed = new Map([
    harness('harness.claude', {
      mcpServers: { db: { command: '~/bin/other' } },
      settings: { values: { roots: ['~/a', '~/c'] } },
    }),
  ]);
  const changes = await plan(composed, changed, ['harness.claude'], nodeHome);
  expect(changes.map((c) => c.item)).toEqual(['settings.roots', 'db']);
});

test('what the CLI is handed stays as declared, though planning compares in the ~/ form', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/mcp.yaml': 'db: { command: /home/user/bin/db-mcp }\n' }),
    host,
  );
  const [change] = await plan(
    composed,
    new Map([harness('harness.claude')]),
    ['harness.claude'],
    nodeHome,
  );
  expect((change!.op!.inputs as EntryInputs).add).toContain('{"command":"/home/user/bin/db-mcp"}');
});

/** Captures Claude Code's state in `home` as `handspike capture` records it: redacted, in the `~/` form. */
async function captureClaude(home: string): Promise<Map<string, CaptureOutcome>> {
  const outcomes = await capture(adapters.filter((a) => a.name === 'claude').map(harnessProvider), {
    host,
    home,
    env: {},
    run: async () => undefined,
    workspaceRoot: '~/workspaces',
    files: [],
    executor: scriptedExecutor(home),
    signal: new AbortController().signal,
    memo: (_key, read) => read(),
  });
  return new Map(outcomes.map((o) => [o.provider, o]));
}

test('a ~/ settings value under a secret-named key settles once apply writes it in full, and stays redacted', async () => {
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/settings.yaml': 'apiKeyHelper: ~/bin/key.sh\n' }),
    host,
  );
  const home = realpathSync(makeScratchDirectory('secret-key'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude/settings.json'), '{}');
  const selected = ['harness.claude'];
  const first = await plan(composed, await captureClaude(home), selected, home);
  const ops = planRun(first, selected).filter((op) => op.formula === settingsKey.name);
  const results = await runOperations(
    {
      executor: scriptedExecutor(home),
      formulas: builtInFormulas,
      backupDir: join(home, 'backups'),
      secrets: [],
      starting: async () => {},
    },
    ops,
  );
  expect(results.map((r) => r.status)).toEqual(['completed']);
  const after = await captureClaude(home);
  const recorded = JSON.stringify(after.get('harness.claude'));
  expect(recorded).toContain('"apiKeyHelper":"<redacted ');
  expect(recorded).not.toContain('key.sh');
  const again = await plan(composed, after, selected, home);
  expect(again.filter((c) => c.item === 'settings.apiKeyHelper')).toEqual([]);
});

test('a settings change under a secret-named key shows the fingerprint capture will record, however it is declared', async () => {
  const home = realpathSync(makeScratchDirectory('secret-detail'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(
    join(home, '.claude/settings.json'),
    JSON.stringify({ apiKeyHelper: '~/bin/key.sh' }),
  );
  const recorded = (await captureClaude(home)).get('harness.claude');
  const fingerprint = /"apiKeyHelper":"(<redacted [^"]+>)"/.exec(JSON.stringify(recorded))?.[1];
  expect(fingerprint).toBeDefined();
  writeFileSync(join(home, '.claude/settings.json'), '{}');
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/settings.yaml': `apiKeyHelper: "${home}/bin/key.sh"\n` }),
    host,
  );
  const changes = await plan(composed, await captureClaude(home), ['harness.claude'], home);
  const change = changes.find((c) => c.item === 'settings.apiKeyHelper');
  expect(change?.detail).toBe(`set to ${JSON.stringify(fingerprint)}`);
});

test('an MCP env path under a secret-named key, stored in full by the tool, matches its ~/ or full declaration', async () => {
  const home = realpathSync(makeScratchDirectory('secret-env'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        db: { command: 'db-mcp', env: { GOOGLE_APPLICATION_CREDENTIALS: `${home}/creds.json` } },
      },
    }),
  );
  const observations = await captureClaude(home);
  expect(JSON.stringify(observations.get('harness.claude'))).not.toContain('creds.json');
  for (const path of ['~/creds.json', `${home}/creds.json`]) {
    const composed = await compose(
      repo({
        'layers/base/harnesses/claude/mcp.yaml': `db: { command: db-mcp, env: { GOOGLE_APPLICATION_CREDENTIALS: "${path}" } }\n`,
      }),
      host,
    );
    const changes = await plan(composed, observations, ['harness.claude'], home);
    expect(changes.filter((c) => c.item === 'db')).toEqual([]);
  }
});

test('a settings path under a secret-named key, in the file in full, matches its ~/ or full declaration', async () => {
  const home = realpathSync(makeScratchDirectory('secret-setting'));
  mkdirSync(join(home, '.claude'));
  writeFileSync(
    join(home, '.claude/settings.json'),
    JSON.stringify({ apiKeyHelper: `${home}/bin/key.sh` }),
  );
  const observations = await captureClaude(home);
  expect(JSON.stringify(observations.get('harness.claude'))).not.toContain('key.sh');
  for (const path of ['~/bin/key.sh', `${home}/bin/key.sh`]) {
    const composed = await compose(
      repo({ 'layers/base/harnesses/claude/settings.yaml': `apiKeyHelper: "${path}"\n` }),
      host,
    );
    const changes = await plan(composed, observations, ['harness.claude'], home);
    expect(changes.filter((c) => c.item === 'settings.apiKeyHelper')).toEqual([]);
  }
});

test('a settings path whose first folder repeats the home folder is recorded once in the ~/ form, and settles', async () => {
  const home = realpathSync(makeScratchDirectory('home-twice'));
  mkdirSync(join(home, '.claude'));
  // Such as /root/root/x for a home of /root.
  const path = `${home}${home}/x`;
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ outputDir: path }));
  const composed = await compose(
    repo({ 'layers/base/harnesses/claude/settings.yaml': `outputDir: "${path}"\n` }),
    host,
  );
  const observations = await captureClaude(home);
  expect(JSON.stringify(observations.get('harness.claude'))).toContain(`"outputDir":"~${home}/x"`);
  const changes = await plan(composed, observations, ['harness.claude'], home);
  expect(changes.filter((c) => c.item === 'settings.outputDir')).toEqual([]);
});
