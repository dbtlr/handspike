import { lstatSync, readlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { entries, hashFiles, isDir, readText, readTree, tilde } from '../capture/files.js';
import type { CapturedFile } from '../capture/files.js';
import type { CaptureContext, Provider } from '../capture/types.js';
import type { harnessNames } from '../fleet/schema.js';

export type HarnessName = (typeof harnessNames)[number];

/**
 * The file handspike writes into every skill folder it installs from agents/skills (ADR-0027), so a later
 * plan can tell its own folders, which it removes once undeclared, from skills added another way.
 */
export const SKILL_MARKER = '.handspike-managed';

/** One skill folder as state records it. */
export type CapturedSkill = {
  name: string;
  path: string;
  /** Where a symlinked skill points, home-relative; the skills CLI links Claude Code to `~/.agents/skills`. */
  linkTo: string | null;
  /** Over the folder's files, leaving out handspike's marker, so it compares with the repo's copy. */
  sha256: string;
  description: string | null;
  /** True when the folder holds handspike's marker: handspike installed it from agents/skills. */
  managed: boolean;
};

/**
 * What every harness adapter reports, in one shape so later phases diff and apply harnesses
 * generically (ADR-0018). Every value is redacted.
 */
export type HarnessObservation = {
  version: string | null;
  /** The settings file the harness shares with handspike, parsed. ADR-0013 governs how the rebuild shares it. */
  settings: { path: string; exists: boolean; values: Record<string, unknown> };
  /** The instructions file handspike will own. */
  instructions: CapturedFile;
  skills: CapturedSkill[];
  marketplaces: Record<string, unknown>;
  plugins: Record<string, unknown>;
  mcpServers: Record<string, unknown>;
  /** Harness-specific extras worth recording, such as Claude Code's agents and commands. */
  extras: Record<string, unknown>;
};

/** The parts of a harness observation that hold named entries handspike can declare. */
export type HarnessSection = 'settings' | 'marketplaces' | 'plugins' | 'mcpServers';

/** How handspike installs a harness. A mise tool is installed with the other global tools. */
export type HarnessInstall = { via: 'mise'; tool: string } | { via: 'script'; command: string };

/** Arguments for one run of the harness CLI, or why the declaration cannot become one. */
export type CliArgs = string[] | { error: string };

/** How handspike drives a harness's own CLI for the entries it declares (ADR-0017). */
export type HarnessCli = {
  program: string;
  addMarketplace(name: string, declared: unknown): CliArgs;
  installPlugin(id: string, declared: unknown): CliArgs;
  addMcp(name: string, declared: unknown): CliArgs;
  removeMcp(name: string): string[];
};

export type HarnessAdapter = {
  name: HarnessName;
  label: string;
  /** The settings file shared with the harness, home-relative, and its format. ADR-0013 governs how the rebuild shares it. */
  settingsFile: string;
  settingsFormat: 'json' | 'toml';
  /** Where handspike installs skills written in this repo, home-relative. */
  ownSkillsDir: string;
  cli: HarnessCli;
  install: HarnessInstall;
  /** This harness's `--agent` name in the skills CLI (vercel-labs/skills). */
  skillsAgent: string;
  /** The instructions file handspike owns, compiled from agents/rules (ADR-0023), home-relative: `~/.claude/CLAUDE.md`. */
  instructionsPath: string;
  /**
   * Where MCP servers live in the settings file, for a harness whose CLI cannot remove one. handspike then
   * merges each declared server into the file at this key instead of running the CLI. Absent means the CLI.
   */
  mcpSettingsKey?: string[];
  /** True for entries another program writes and manages, which handspike neither enforces nor reports. */
  isAppManaged(section: HarnessSection, key: string): boolean;
  /** True when the observation shows the harness itself is not usable here and must be installed. */
  needsInstall(observed: HarnessObservation | undefined): boolean;
  /** The folder whose presence means the harness has run on this machine. */
  home(ctx: CaptureContext): string;
  capture(ctx: CaptureContext): Promise<HarnessObservation>;
};

/** The `description` line of a SKILL.md front matter, if it has one. */
function skillDescription(text: string | undefined): string | null {
  const front = text?.match(/^---\n([\s\S]*?)\n---/)?.[1];
  const line = front?.split('\n').find((l) => l.startsWith('description:'));
  return line === undefined
    ? null
    : line
        .slice('description:'.length)
        .trim()
        .replace(/^["']|["']$/g, '');
}

/** Every skill folder in a skills directory. Dot folders belong to the harness itself and are left out. */
export async function captureSkills(ctx: CaptureContext, dir: string): Promise<CapturedSkill[]> {
  const skills: CapturedSkill[] = [];
  for (const name of await entries(dir)) {
    const path = join(dir, name);
    if (!isDir(path)) {
      continue;
    }
    const link = lstatSync(path).isSymbolicLink()
      ? resolve(dirname(path), readlinkSync(path))
      : null;
    const files = await readTree(path);
    const managed = files.delete(SKILL_MARKER);
    skills.push({
      name,
      path: tilde(ctx.home, path),
      linkTo: link === null ? null : tilde(ctx.home, link),
      sha256: hashFiles(files),
      description: skillDescription(await readText(join(path, 'SKILL.md'))),
      managed,
    });
  }
  return skills;
}

/** The first line of `<command> --version`, or null when the command is not on PATH. */
export async function versionOf(ctx: CaptureContext, command: string): Promise<string | null> {
  const result = await ctx.run(command, ['--version']);
  return result?.code === 0 ? (result.stdout.trim().split('\n')[0] ?? null) : null;
}

const count = (value: unknown[] | Record<string, unknown>): number =>
  Array.isArray(value) ? value.length : Object.keys(value).length;

/** Wraps an adapter as the provider `harness.<name>`. */
export function harnessProvider(adapter: HarnessAdapter): Provider {
  return {
    id: `harness.${adapter.name}`,
    description: `${adapter.label}: settings, instructions, skills, plugins, and MCP servers.`,
    appliesTo: () => true,
    async capture(ctx) {
      const listed = ctx.host.harnesses.includes(adapter.name);
      if (!isDir(adapter.home(ctx))) {
        return {
          status: 'absent',
          summary: `${adapter.label} has not run here${listed ? ', but the host file lists it' : ''}`,
        };
      }
      const data = await adapter.capture(ctx);
      const parts = [
        data.version ?? 'version unknown',
        `${count(data.skills)} skills`,
        `${count(data.plugins)} plugins`,
        `${count(data.mcpServers)} MCP servers`,
      ];
      if (!listed) {
        parts.push('not listed in the host file');
      }
      return { status: 'captured', summary: parts.join(', '), data };
    },
  };
}

type Json = Record<string, unknown>;
export const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
export const asObject = (value: unknown): Json => (isObject(value) ? value : {});

/** Marketplace and plugin hooks for a harness whose plugins handspike does not drive yet: declaring one is an error. */
export const pluginsNotSupported = (
  label: string,
): Pick<HarnessCli, 'addMarketplace' | 'installPlugin'> => ({
  addMarketplace: () => ({ error: `handspike does not install ${label} marketplaces yet` }),
  installPlugin: () => ({ error: `handspike does not install ${label} plugins yet` }),
});

/** `--flag K=V` (or `K: V` with a separator) for each entry of a declared env or header map. */
export function flagPairs(flag: string, map: unknown, separator = '='): string[] {
  return isObject(map)
    ? Object.entries(map).flatMap(([k, v]) => [flag, `${k}${separator}${String(v)}`])
    : [];
}
