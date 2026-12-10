import { captureFile, readText } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import {
  captureSkills,
  parseCapturedToml,
  sharedSkillsDir,
  tableAt,
  versionOf,
  withoutTables,
} from './adapter.js';
import type { EntryStore, HarnessAdapter } from './adapter.js';

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};

/** Entries the ChatGPT app writes into config.toml on its own, and rewrites on every update. */
const appPluginSources = ['@openai-bundled', '@openai-primary-runtime'];
const appSettings = new Set(['notify', 'desktop']);
const appMcpServers = new Set(['node_repl']);

/** Codex ships inside these apps when its CLI is not installed on its own. */
const bundlingApps = ['/Applications/Codex.app', '/Applications/ChatGPT.app'];

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

const codexStore = (table: string): EntryStore => ({
  file: '~/.codex/config.toml',
  format: 'toml',
  at: [table],
  writes: ['~/.codex/config.toml'],
});

// config.toml holds marketplaces, plugins, and MCP servers, and the CLI writes all of them there.
const stores = {
  marketplaces: codexStore('marketplaces'),
  plugins: codexStore('plugins'),
  mcpServers: codexStore('mcp_servers'),
};

export const codex: HarnessAdapter = {
  name: 'codex',
  label: 'Codex',
  settingsFile: '~/.codex/config.toml',
  settingsFormat: 'toml',
  ownSkillsDir: '~/.codex/skills',
  cli: {
    program: 'codex',
    // A marketplace is declared as config.toml records it: { source_type, source }.
    addMarketplace(name, declared) {
      const source = isObject(declared) ? declared.source : undefined;
      return typeof source === 'string'
        ? ['plugin', 'marketplace', 'add', source]
        : { error: `marketplace ${name} needs a source` };
    },
    installPlugin: (id) => ['plugin', 'add', id],
    // An MCP server is declared as config.toml records it: { command, args, env } or { url }.
    addMcp(name, declared) {
      if (!isObject(declared)) {
        return { error: `MCP server ${name} must be an object` };
      }
      if (typeof declared.url === 'string') {
        // `codex mcp add --url` sets the url alone. Adding the server without its other fields
        // would replace one that works with one that does not, so it is refused before anything
        // is removed.
        // A null field is one left out, as the check reads it.
        const others = Object.keys(declared).filter(
          (field) => field !== 'url' && declared[field] != null,
        );
        if (others.length > 0) {
          return {
            error: `MCP server ${name} declares ${others.join(', ')} with its url, which codex mcp add cannot set`,
          };
        }
        return ['mcp', 'add', name, '--url', declared.url];
      }
      if (typeof declared.command !== 'string') {
        return { error: `MCP server ${name} needs a command or a url` };
      }
      const env = isObject(declared.env)
        ? Object.entries(declared.env).flatMap(([k, v]) => ['--env', `${k}=${String(v)}`])
        : [];
      const args = Array.isArray(declared.args) ? declared.args.map(String) : [];
      return ['mcp', 'add', name, ...env, '--', declared.command, ...args];
    },
    removeMcp: (name) => ['mcp', 'remove', name],
  },
  entryStores: stores,
  // mise's `codex` is the prebuilt CLI on macOS and Linux; `latest` keeps it current (ADR-0020).
  install: { via: 'mise', tool: 'codex' },
  skillsAgent: 'codex',
  // The CLI keeps no copy of its own for Codex: its global folder is the shared one.
  skillsCli: { label: 'Codex', globalDir: sharedSkillsDir, readsShared: true },
  instructionsPath: '~/.codex/AGENTS.md',
  isAppManaged(section, key) {
    if (section === 'settings') {
      return appSettings.has(key);
    }
    if (section === 'marketplaces') {
      return key.startsWith('openai-');
    }
    if (section === 'plugins') {
      return appPluginSources.some((source) => key.endsWith(source));
    }
    return appMcpServers.has(key);
  },
  needsInstall: (observed) => observed?.extras.cliOnPath !== true,
  home: '~/.codex',
  async capture(ctx) {
    const { executor } = ctx;
    const root = '~/.codex';
    const configFile = stores.mcpServers.file;
    const text = await readText(executor, configFile);
    const config = asObject(
      redactValue(
        homeRelative(text === undefined ? {} : parseCapturedToml(configFile, text), ctx.home),
      ),
    );

    // config.toml holds settings, plugins, marketplaces, and MCP servers together; split them so
    // every harness reports the same shape.
    const settings = withoutTables(config, stores.plugins, stores.marketplaces, stores.mcpServers);

    const cli = await versionOf(ctx, 'codex');
    let app: string | undefined;
    for (const path of bundlingApps) {
      if ((await executor.stat(path, { follow: true })) !== null) {
        app = path;
        break;
      }
    }
    return {
      version: cli ?? (app === undefined ? null : `bundled with ${app.split('/').pop()}`),
      settings: { path: configFile, exists: text !== undefined, values: settings },
      instructions: await captureFile(executor, childPath(root, 'AGENTS.md')),
      // Codex reads its own skills folder and the shared ~/.agents/skills, where the skills CLI installs.
      skills: [
        ...(await captureSkills(ctx, childPath(root, 'skills'))),
        ...(await captureSkills(ctx, sharedSkillsDir)),
      ],
      marketplaces: tableAt(config, stores.marketplaces),
      plugins: tableAt(config, stores.plugins),
      mcpServers: tableAt(config, stores.mcpServers),
      extras: { cliOnPath: cli !== null },
    };
  },
};
