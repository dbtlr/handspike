import { captureFile, readJson } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import {
  asObject,
  captureSkills,
  flagPairs,
  isObject,
  pluginsNotSupported,
  readJsonStore,
  versionOf,
} from './adapter.js';
import type { HarnessAdapter } from './adapter.js';

const stores = {
  mcpServers: {
    file: '~/.gemini/config/mcp_config.json',
    format: 'json',
    at: ['mcpServers'],
    writes: ['~/.gemini/config/mcp_config.json'],
  },
} satisfies HarnessAdapter['entryStores'];

/**
 * Google Antigravity's CLI, `agy`, which replaced Gemini CLI. It keeps its files under ~/.gemini:
 * settings in antigravity-cli/settings.json, MCP servers in config/mcp_config.json (written by
 * `agy mcp add`), skills in config/skills, and global instructions in GEMINI.md.
 */
export const antigravity: HarnessAdapter = {
  name: 'antigravity',
  label: 'Antigravity CLI',
  settingsFile: '~/.gemini/antigravity-cli/settings.json',
  settingsFormat: 'json',
  ownSkillsDir: '~/.gemini/config/skills',
  cli: {
    program: 'agy',
    ...pluginsNotSupported('Antigravity'),
    // Declared as mcp_config.json records a server: { command, args, env } or { serverUrl, headers }.
    // agy takes every flag before the server name.
    addMcp(name, declared) {
      if (!isObject(declared)) {
        return { error: `MCP server ${name} must be an object` };
      }
      if (typeof declared.serverUrl === 'string') {
        return [
          'mcp',
          'add',
          ...flagPairs('--header', declared.headers, ': '),
          name,
          declared.serverUrl,
        ];
      }
      if (typeof declared.command !== 'string') {
        return { error: `MCP server ${name} needs a command or a serverUrl` };
      }
      const args = Array.isArray(declared.args) ? declared.args.map(String) : [];
      return [
        'mcp',
        'add',
        ...flagPairs('--env', declared.env),
        name,
        '--',
        declared.command,
        ...args,
      ];
    },
    removeMcp: (name) => ['mcp', 'remove', name],
  },
  entryStores: stores,
  // mise's `antigravity-cli` is Google's prebuilt release; `latest` keeps it current (ADR-0020).
  install: { via: 'mise', tool: 'antigravity-cli' },
  skillsAgent: 'antigravity',
  skillsCli: { label: 'Antigravity', globalDir: '~/.gemini/config/skills', readsShared: false },
  instructionsPath: '~/.gemini/GEMINI.md',
  isAppManaged: () => false,
  needsInstall: (observed) => observed?.version == null,
  home: '~/.gemini',
  async capture(ctx) {
    const { executor } = ctx;
    const root = '~/.gemini';
    const settingsFile = childPath(root, 'antigravity-cli/settings.json');
    const settings = await readJson(executor, settingsFile);
    return {
      version: await versionOf(ctx, 'agy'),
      settings: {
        path: settingsFile,
        exists: settings !== undefined,
        values: asObject(redactValue(homeRelative(settings ?? {}, ctx.home))),
      },
      instructions: await captureFile(executor, childPath(root, 'GEMINI.md')),
      skills: await captureSkills(ctx, childPath(root, 'config/skills')),
      marketplaces: {},
      plugins: {},
      mcpServers: asObject(
        redactValue(homeRelative(await readJsonStore(ctx, stores.mcpServers), ctx.home)),
      ),
      extras: {},
    };
  },
};
