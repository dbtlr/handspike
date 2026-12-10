import { captureFile, readText } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import {
  asObject,
  captureSkills,
  flagPairs,
  isObject,
  parseCapturedToml,
  pluginsNotSupported,
  tableAt,
  versionOf,
  withoutTables,
} from './adapter.js';
import type { HarnessAdapter } from './adapter.js';

const stores = {
  mcpServers: {
    file: '~/.grok/config.toml',
    format: 'toml',
    at: ['mcp_servers'],
    writes: ['~/.grok/config.toml'],
  },
} satisfies HarnessAdapter['entryStores'];

/**
 * Grok Build (xai-org/grok-build), the `grok` CLI. ~/.grok/config.toml holds settings and MCP
 * servers, and grok writes it too (`/settings`, `grok mcp add`). Every `*.md` in ~/.grok/rules/
 * is a global rule, so handspike owns one file there.
 */
export const grok: HarnessAdapter = {
  name: 'grok',
  label: 'Grok Build',
  settingsFile: '~/.grok/config.toml',
  settingsFormat: 'toml',
  ownSkillsDir: '~/.grok/skills',
  cli: {
    program: 'grok',
    ...pluginsNotSupported('Grok Build'),
    // Declared as config.toml records a server: { command, args, env } or { url, headers, transport? }.
    addMcp(name, declared) {
      if (!isObject(declared)) {
        return { error: `MCP server ${name} must be an object` };
      }
      if (typeof declared.url === 'string') {
        const transport =
          typeof declared.transport === 'string' ? ['--transport', declared.transport] : [];
        return [
          'mcp',
          'add',
          '--scope',
          'user',
          ...transport,
          ...flagPairs('--header', declared.headers, ': '),
          name,
          declared.url,
        ];
      }
      if (typeof declared.command !== 'string') {
        return { error: `MCP server ${name} needs a command or a url` };
      }
      const args = Array.isArray(declared.args) ? declared.args.map(String) : [];
      return [
        'mcp',
        'add',
        '--scope',
        'user',
        ...flagPairs('--env', declared.env),
        name,
        '--',
        declared.command,
        ...args,
      ];
    },
    removeMcp: (name) => ['mcp', 'remove', '--scope', 'user', name],
  },
  entryStores: stores,
  // mise's `grok` is xAI's prebuilt release; `latest` keeps it current (ADR-0020).
  install: { via: 'mise', tool: 'grok' },
  skillsAgent: 'grok',
  skillsCli: { label: 'Grok Build', globalDir: '~/.grok/skills', readsShared: false },
  instructionsPath: '~/.grok/rules/AGENTS.md',
  isAppManaged: () => false,
  needsInstall: (observed) => observed?.version == null,
  home: '~/.grok',
  async capture(ctx) {
    const { executor } = ctx;
    const root = '~/.grok';
    const configFile = stores.mcpServers.file;
    const text = await readText(executor, configFile);
    const config = asObject(
      redactValue(
        homeRelative(text === undefined ? {} : parseCapturedToml(configFile, text), ctx.home),
      ),
    );
    // Plugins and marketplaces stay settings until handspike drives them.
    const settings = withoutTables(config, stores.mcpServers);
    return {
      version: await versionOf(ctx, 'grok'),
      settings: { path: configFile, exists: text !== undefined, values: settings },
      instructions: await captureFile(executor, childPath(root, 'rules/AGENTS.md')),
      skills: await captureSkills(ctx, childPath(root, 'skills')),
      marketplaces: {},
      plugins: {},
      mcpServers: tableAt(config, stores.mcpServers),
      extras: {},
    };
  },
};
