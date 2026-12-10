import { captureFile, entries, readJson } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import type { Executor } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import { captureSkills, versionOf } from './adapter.js';
import type { HarnessAdapter } from './adapter.js';

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** Markdown files in a folder, by name without the extension. */
async function markdownNames(executor: Executor, dir: string): Promise<string[]> {
  return (await entries(executor, dir)).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3));
}

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

export const claude: HarnessAdapter = {
  name: 'claude',
  label: 'Claude Code',
  settingsFile: '~/.claude/settings.json',
  settingsFormat: 'json',
  ownSkillsDir: '~/.claude/skills',
  cli: {
    program: 'claude',
    // A marketplace is declared as Claude Code records it: { source: github, repo } or { source: git|url, url }.
    addMarketplace(name, declared) {
      if (!isObject(declared)) {
        return { error: `marketplace ${name} needs { source, repo } or { source, url }` };
      }
      const where = declared.source === 'github' ? declared.repo : (declared.url ?? declared.path);
      if (typeof where !== 'string') {
        return { error: `marketplace ${name} has no repo, url, or path` };
      }
      return ['plugin', 'marketplace', 'add', where, '--scope', 'user'];
    },
    // No --yes: a plugin whose marketplace declares a command to run needs the operator's own approval.
    installPlugin: (id) => ['plugin', 'install', id, '--scope', 'user'],
    addMcp: (name, declared) =>
      isObject(declared)
        ? ['mcp', 'add-json', name, JSON.stringify(declared), '--scope', 'user']
        : { error: `MCP server ${name} must be an object` },
    removeMcp: (name) => ['mcp', 'remove', name, '--scope', 'user'],
  },
  entryStores: {
    // The source of each marketplace, not where it is cached or when it last refreshed.
    marketplaces: {
      file: '~/.claude/plugins/known_marketplaces.json',
      format: 'json',
      at: [],
      entry: (raw) => asObject(raw).source ?? null,
      writes: ['~/.claude/plugins/known_marketplaces.json', '~/.claude/settings.json'],
    },
    plugins: {
      file: '~/.claude/plugins/installed_plugins.json',
      format: 'json',
      at: ['plugins'],
      writes: ['~/.claude/plugins/installed_plugins.json', '~/.claude/settings.json'],
    },
    // User-scope MCP servers live in ~/.claude.json, beside a lot of state handspike does not record.
    mcpServers: {
      file: '~/.claude.json',
      format: 'json',
      at: ['mcpServers'],
      writes: ['~/.claude.json'],
    },
  },
  // The native install updates itself, so harness updates arrive as they are released.
  install: { via: 'script', command: 'curl -fsSL https://claude.ai/install.sh | bash' },
  skillsAgent: 'claude-code',
  skillsCli: { label: 'Claude Code', globalDir: '~/.claude/skills', readsShared: false },
  instructionsPath: '~/.claude/CLAUDE.md',
  // `claude plugin` records what it installs in settings.json; plugins.yaml declares those.
  isAppManaged: (section, key) =>
    section === 'settings' && (key === 'enabledPlugins' || key === 'extraKnownMarketplaces'),
  needsInstall: (observed) => observed?.version == null,
  home: '~/.claude',
  async capture(ctx) {
    const { executor } = ctx;
    const root = '~/.claude';
    const settingsFile = childPath(root, 'settings.json');
    const settings = await readJson(executor, settingsFile);

    // Marketplaces: keep where each comes from, not where it is cached or when it last refreshed.
    const known = asObject(
      await readJson(executor, childPath(root, 'plugins/known_marketplaces.json')),
    );
    const marketplaces = Object.fromEntries(
      Object.entries(known)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, entry]) => [
          name,
          redactValue(homeRelative(asObject(entry).source ?? null, ctx.home)),
        ]),
    );

    // Installed plugins, by id, with the version and scope Claude Code recorded.
    const installed = asObject(
      asObject(await readJson(executor, childPath(root, 'plugins/installed_plugins.json'))).plugins,
    );
    const plugins = Object.fromEntries(
      Object.entries(installed)
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([id, installs]) => [
          id,
          (Array.isArray(installs) ? installs : [installs]).map((i) => {
            const { version, scope } = asObject(i);
            return { version: version ?? null, scope: scope ?? null };
          }),
        ]),
    );

    // User-scope MCP servers live in ~/.claude.json, beside a lot of state handspike does not record.
    const mcpServers = asObject(
      redactValue(
        homeRelative(asObject(await readJson(executor, '~/.claude.json')).mcpServers, ctx.home),
      ),
    );

    return {
      version: await versionOf(ctx, 'claude'),
      settings: {
        path: settingsFile,
        exists: settings !== undefined,
        values: asObject(redactValue(homeRelative(settings ?? {}, ctx.home))),
      },
      instructions: await captureFile(executor, childPath(root, 'CLAUDE.md')),
      skills: await captureSkills(ctx, childPath(root, 'skills')),
      marketplaces,
      plugins,
      mcpServers,
      extras: {
        agents: await markdownNames(executor, childPath(root, 'agents')),
        commands: await markdownNames(executor, childPath(root, 'commands')),
        keybindings: (await readJson(executor, childPath(root, 'keybindings.json'))) !== undefined,
      },
    };
  },
};
