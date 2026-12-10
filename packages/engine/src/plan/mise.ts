import { stringify } from 'smol-toml';

import { sha256 } from '../capture/files.js';
import type { CapturedFile } from '../capture/files.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import { installerTool, miseInstaller } from '../formulas/installer.js';
import { miseTool, pinHolds } from '../formulas/mise.js';
import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { document, miseSchema, skillsSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Observations, Planner } from './types.js';

export type MiseObservation = {
  config: CapturedFile;
  outdated?: Record<string, { current: string | null; latest: string | null }>;
  tools: Record<string, { requested: string | null; version: string; installed: boolean }[]>;
};

/** The installed version of a tool that the pin accepts, as mise's capture lists it, if any. */
const installedAt = (current: MiseObservation | undefined, name: string, version: string) =>
  current?.tools[name]?.find(
    (v) => v.installed && pinHolds(version, { version: v.version, requested: v.requested }),
  );

/**
 * True when mise has the tool installed and current, so the mise planner plans nothing for it: a
 * version the pin accepts is installed, and a tool at `latest` is not behind its latest release.
 */
export const toolHolds = (
  current: MiseObservation | undefined,
  name: string,
  version: string,
): boolean =>
  installedAt(current, name, version) !== undefined &&
  !(version === 'latest' && current?.outdated?.[name] !== undefined);

/** The global config handspike owns, home-relative. */
const configPath = '~/.config/mise/config.toml';

/** The ids of the operations every mise tool depends on: the global config, and mise itself. */
const configId = `${filesFile.name}:${configPath}`;
const miseId = `${installerTool.name}:mise`;

/** Declared tools plus the CLI of every harness the host lists that mise installs. Sorted by name. */
export function desiredTools(
  composed: Composed,
): Record<string, { version: string; reason: string }> {
  const tools: Record<string, { version: string; reason: string }> = {};
  for (const [name, version] of Object.entries(document(composed.data, 'mise', miseSchema).tools)) {
    tools[name] = { version, reason: 'declared' };
  }
  for (const adapter of adapters) {
    if (adapter.install.via === 'mise' && composed.host.harnesses.includes(adapter.name)) {
      tools[adapter.install.tool] ??= {
        version: 'latest',
        reason: `the ${adapter.label} harness CLI`,
      };
    }
  }
  if (document(composed.data, 'skills', skillsSchema).install.length > 0) {
    tools['npm:skills'] ??= { version: 'latest', reason: 'the skills CLI, for declared skills' };
  }
  return Object.fromEntries(Object.entries(tools).toSorted(([a], [b]) => a.localeCompare(b)));
}

/** mise CLIs of the harnesses the host lists. They track each release, so mise's minimum release age skips them. */
function harnessTools(composed: Composed): string[] {
  return adapters.flatMap((a) =>
    a.install.via === 'mise' && composed.host.harnesses.includes(a.name) ? [a.install.tool] : [],
  );
}

/** Declared settings, with the harness CLIs added to `minimum_release_age_excludes`. */
function miseSettings(composed: Composed): Record<string, unknown> {
  const { settings } = document(composed.data, 'mise', miseSchema);
  const harness = harnessTools(composed);
  if (harness.length === 0) {
    return settings;
  }
  const declared = Array.isArray(settings.minimum_release_age_excludes)
    ? settings.minimum_release_age_excludes.map(String)
    : [];
  const excludes = [...new Set([...declared, ...harness])].toSorted((a, b) => a.localeCompare(b));
  return { ...settings, minimum_release_age_excludes: excludes };
}

export function renderMiseConfig(
  composed: Composed,
  desired: Record<string, { version: string }> = desiredTools(composed),
): string {
  const tools = Object.fromEntries(Object.entries(desired).map(([name, t]) => [name, t.version]));
  const settings = miseSettings(composed);
  const config = Object.keys(settings).length === 0 ? { tools } : { tools, settings };
  return `# Managed by handspike. Do not edit: handspike apply replaces this file.\n# Edit layers/*/mise.yaml in the handspike repository.\n\n${stringify(config)}\n`;
}

/** What the mise planner works out once per plan, and `miseToolOperation` is handed rather than recomputing per tool. */
export type MisePlan = {
  tools: ReturnType<typeof desiredTools>;
  /** The hash of the global config `renderMiseConfig` gives. */
  configSha256: string;
};

const misePlanOf = (composed: Composed, tools = desiredTools(composed)): MisePlan => ({
  tools,
  configSha256: sha256(renderMiseConfig(composed, tools)),
});

/**
 * The operation that installs one tool mise holds in its global config, at the version
 * `desiredTools` gives it, for the mise planner and for a harness planner whose CLI mise installs
 * alike. It requires the global config and mise itself, both planned by the mise planner, and
 * reports which of the two the observations show already true: mise is installed unless its
 * provider found it absent, and the config holds when the file is what `renderMiseConfig` gives.
 * A planner that asks for several tools passes the `plan` it computed once; without it, it is
 * computed here.
 */
export function miseToolOperation(
  composed: Composed,
  observations: Observations,
  name: string,
  plan: MisePlan = misePlanOf(composed),
): { op: Operation; satisfied: string[]; plannedBy: Record<string, string> } {
  const tool = plan.tools[name];
  if (tool === undefined) {
    throw new Error(`${name} is not a tool mise holds for this host`);
  }
  const config = observed<MiseObservation>(observations, 'mise')?.config;
  const satisfied = [
    ...(config?.exists === true && config.sha256 === plan.configSha256 ? [configId] : []),
    ...(observations.get('mise')?.status === 'absent' ? [] : [miseId]),
  ];
  return {
    op: operation(miseTool, { name, version: tool.version }, [configId, miseId]),
    satisfied,
    plannedBy: { [configId]: misePlanner.provider, [miseId]: misePlanner.provider },
  };
}

export const misePlanner: Planner = {
  provider: 'mise',
  async plan(composed, observations) {
    const current = observed<MiseObservation>(observations, 'mise');
    const changes: Change[] = [];
    const tools = desiredTools(composed);
    const misePlan = misePlanOf(composed, tools);
    // With no tools declared, handspike does not own the global config.
    if (Object.keys(tools).length === 0) {
      return [];
    }
    // mise is installed standalone, into ~/.local/bin, and updates itself (settings.self_update).
    if (observations.get('mise')?.status === 'absent') {
      changes.push({
        provider: 'mise',
        action: 'install',
        item: 'mise',
        detail: `standalone, into ~/.local/bin, with ${miseInstaller}`,
        op: operation(installerTool, { tool: 'mise' }),
      });
    }
    for (const [name, { version, reason }] of Object.entries(tools)) {
      if (toolHolds(current, name, version)) {
        continue;
      }
      if (installedAt(current, name, version) === undefined) {
        changes.push({
          provider: 'mise',
          action: 'install',
          item: name,
          detail: `${version}, ${reason}`,
          ...miseToolOperation(composed, observations, name, misePlan),
        });
      } else {
        const { current: from, latest } = current?.outdated?.[name] ?? {};
        changes.push({
          provider: 'mise',
          action: 'update',
          item: name,
          detail: `${from ?? '?'} → ${latest ?? 'latest'}`,
          ...miseToolOperation(composed, observations, name, misePlan),
        });
      }
    }
    for (const name of Object.keys(current?.tools ?? {})) {
      if (!(name in tools)) {
        changes.push({
          provider: 'mise',
          action: 'unmanaged',
          item: name,
          detail: 'in the global config, not declared',
        });
      }
    }
    const config = renderMiseConfig(composed, tools);
    const path = configPath;
    if (current?.config.exists !== true) {
      changes.push({
        provider: 'mise',
        action: 'install',
        item: path,
        detail: 'owned global config',
        file: { path, before: null, after: config },
        op: operation(filesFile, { path, content: config, replaces: null }),
      });
    } else if (current.config.sha256 !== sha256(config)) {
      changes.push({
        provider: 'mise',
        action: 'update',
        item: path,
        detail: 'owned global config; replaces the current file (backed up)',
        file: { path, before: current.config.content ?? '', after: config },
        op: operation(filesFile, {
          path,
          content: config,
          replaces: current.config.sha256 ?? null,
        }),
      });
    }
    return changes;
  },
};
