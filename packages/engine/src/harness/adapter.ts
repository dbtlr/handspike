import { parse as parseToml } from 'smol-toml';

import {
  entries,
  hashFiles,
  isDir,
  onDisk,
  readJson,
  readText,
  readTree,
} from '../capture/files.js';
import type { CapturedFile } from '../capture/files.js';
import type { CaptureContext, Provider } from '../capture/types.js';
import { resolvePath } from '../executor/executor.js';
import { childPath } from '../executor/path.js';
import type { harnessNames } from '../fleet/schema.js';

export type HarnessName = (typeof harnessNames)[number];

/**
 * The file handspike writes into every skill folder it installs from agents/skills (ADR-0027), so a later
 * plan can tell its own folders, which it removes once undeclared, from skills added another way.
 */
export const SKILL_MARKER = '.handspike-managed';

/** Where the skills CLI keeps the shared copy of a global skill, home-relative (ADR-0035). */
export const sharedSkillsDir = '~/.agents/skills';

/**
 * A skill folder's files without handspike's marker, and without anything under that name, whatever
 * its type: a folder or a link of that name is not the marker, but it is not the skill's content either.
 */
export function withoutMarker<T>(files: Map<string, T>): Map<string, T> {
  return new Map(
    [...files].filter(([path]) => path !== SKILL_MARKER && !path.startsWith(`${SKILL_MARKER}/`)),
  );
}

/** One skill folder as state records it. */
export type CapturedSkill = {
  name: string;
  path: string;
  /**
   * Where a symlinked skill leads on disk, home-relative (`onDisk`); the skills CLI links Claude
   * Code to the shared copy in `~/.agents/skills`.
   */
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

/** The sections of a harness that its own CLI changes. */
export type CliSection = Exclude<HarnessSection, 'settings'>;

/**
 * Where a harness's CLI keeps the entries of one section, so a formula can read them live,
 * unredacted, through an executor (ADR-0017). Paths are home-relative.
 */
export type EntryStore = {
  file: string;
  format: 'json' | 'toml';
  /** The names from the top of the parsed file down to the table whose keys are the entries. */
  at: string[];
  /** What a declaration compares with, taken from one entry as the file holds it. Absent: the entry itself. */
  entry?(raw: unknown): unknown;
  /** Every file the CLI writes when it changes an entry, which apply backs up first. */
  writes: string[];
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
  /** Where the CLI keeps each section it drives. A section with no store is one handspike cannot read back. */
  entryStores: Partial<Record<CliSection, EntryStore>>;
  install: HarnessInstall;
  /** This harness's `--agent` name in the skills CLI (vercel-labs/skills). */
  skillsAgent: string;
  /**
   * How the skills CLI (1.9.0) treats this agent globally: the name `skills list --json` gives it,
   * its global skills folder (home-relative), and whether it reads the shared copy directly. The
   * CLI writes nothing for such an agent in its own folder.
   */
  skillsCli: { label: string; globalDir: string; readsShared: boolean };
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
  /** The folder whose presence means the harness has run on this machine, home-relative. */
  home: string;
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

/** Every skill folder in a skills directory, home-relative or absolute. Dot folders belong to the harness itself and are left out. */
export async function captureSkills(ctx: CaptureContext, dir: string): Promise<CapturedSkill[]> {
  const skills: CapturedSkill[] = [];
  const { executor } = ctx;
  for (const name of await entries(executor, dir)) {
    const path = childPath(dir, name);
    if (!(await isDir(executor, path))) {
      continue;
    }
    // The folder exists, so the link leads somewhere. Its text is relative to the real folder
    // that holds it, which is not `dir` when a folder on the way is itself a link.
    const linkTo =
      (await executor.stat(resolvePath(executor, path)))?.type === 'symlink'
        ? await onDisk(executor, path)
        : null;
    // The marker is a regular file handspike wrote, as `skills.folder` reads it: a link or a
    // folder of that name is not one. It, and anything under that name, is left out of the hash.
    const files = withoutMarker(await readTree(executor, path));
    const managed =
      (await executor.stat(resolvePath(executor, childPath(path, SKILL_MARKER))))?.type === 'file';
    skills.push({
      name,
      path,
      linkTo,
      sha256: hashFiles(files),
      description: skillDescription(await readText(executor, childPath(path, 'SKILL.md'))),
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
      if (!(await isDir(ctx.executor, adapter.home))) {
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

/**
 * Parses a harness's TOML file for capture. One that does not parse is named, and its text is
 * left out of the error: a parser's message quotes the lines around the fault, which may hold a
 * secret, and a capture's failure is shown and stored as it is.
 */
export function parseCapturedToml(path: string, text: string): unknown {
  try {
    return parseToml(text);
  } catch {
    throw new Error(`${path} is not valid TOML`);
  }
}

/** The table of a parsed document that a store names with `at`, as an object (empty when it is not there). */
export function tableAt(doc: unknown, store: EntryStore): Json {
  let node = doc;
  for (const name of store.at) {
    node = asObject(node)[name];
  }
  return asObject(node);
}

/** The entries of a JSON store, read through the capture's reads from the file the store names. */
export async function readJsonStore(ctx: CaptureContext, store: EntryStore): Promise<Json> {
  return tableAt(await readJson(ctx.executor, store.file), store);
}

/** A parsed document without the top-level tables that stores name, which a harness reports as their own sections. */
export function withoutTables(doc: Json, ...stores: (EntryStore | undefined)[]): Json {
  const named = new Set(stores.flatMap((s) => (s === undefined ? [] : s.at.slice(0, 1))));
  return Object.fromEntries(Object.entries(doc).filter(([key]) => !named.has(key)));
}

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
