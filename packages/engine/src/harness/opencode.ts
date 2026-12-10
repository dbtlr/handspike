import { captureFile, readText } from '../capture/files.js';
import { homeRelative } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import {
  asObject,
  captureSkills,
  pluginsNotSupported,
  sharedSkillsDir,
  versionOf,
} from './adapter.js';
import type { HarnessAdapter } from './adapter.js';

/**
 * OpenCode 2 (anomalyco/opencode). Its global config is ~/.config/opencode/opencode.json, which
 * `opencode mcp add` and `opencode plugin add` also write. Its CLI can add an MCP server but not
 * remove one, so handspike merges declared servers into `mcp.servers` itself.
 */
export const opencode: HarnessAdapter = {
  name: 'opencode',
  label: 'OpenCode',
  settingsFile: '~/.config/opencode/opencode.json',
  settingsFormat: 'json',
  ownSkillsDir: '~/.config/opencode/skills',
  // Declared as opencode.json records a server: { type: local, command: [...], environment } or { type: remote, url, headers }.
  mcpSettingsKey: ['mcp', 'servers'],
  cli: {
    program: 'opencode',
    ...pluginsNotSupported('OpenCode'),
    addMcp: (name) => ({
      error: `MCP server ${name} is merged into opencode.json, not added with the CLI`,
    }),
    removeMcp: () => [],
  },
  // Its servers are merged into opencode.json by the settings.key formula, not read back from a store.
  entryStores: {},
  // mise's `opencode` is OpenCode 2 (npm:@opencode/cli); `latest` keeps it current (ADR-0020).
  install: { via: 'mise', tool: 'opencode' },
  skillsAgent: 'opencode',
  skillsCli: { label: 'OpenCode', globalDir: '~/.config/opencode/skills', readsShared: true },
  instructionsPath: '~/.config/opencode/AGENTS.md',
  isAppManaged: (section, key) => section === 'settings' && key === '$schema',
  needsInstall: (observed) => observed?.version == null,
  home: '~/.config/opencode',
  async capture(ctx) {
    const { executor } = ctx;
    const root = '~/.config/opencode';
    const configFile = childPath(root, 'opencode.json');
    const text = await readText(executor, configFile);
    let config: Record<string, unknown> = {};
    try {
      config = asObject(
        redactValue(homeRelative(text === undefined ? {} : JSON.parse(text), ctx.home)),
      );
    } catch {
      throw new Error(`${configFile} is not plain JSON; handspike cannot merge into JSONC`);
    }
    // MCP servers are reported in their own section; anything else under `mcp` stays a setting.
    const { servers, ...mcpRest } = asObject(config.mcp);
    const { mcp: _mcp, ...rest } = config;
    const settings = Object.keys(mcpRest).length > 0 ? { ...rest, mcp: mcpRest } : rest;
    return {
      version: await versionOf(ctx, 'opencode'),
      settings: { path: configFile, exists: text !== undefined, values: settings },
      instructions: await captureFile(executor, childPath(root, 'AGENTS.md')),
      // OpenCode also reads the shared ~/.agents/skills, where the skills CLI installs for it.
      skills: [
        ...(await captureSkills(ctx, childPath(root, 'skills'))),
        ...(await captureSkills(ctx, sharedSkillsDir)),
      ],
      marketplaces: {},
      plugins: {},
      mcpServers: asObject(servers),
      extras: {},
    };
  },
};
