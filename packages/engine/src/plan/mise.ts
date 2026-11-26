import { stringify } from 'smol-toml';

import { sha256 } from '../capture/files.js';
import type { CapturedFile } from '../capture/files.js';
import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { document, miseSchema, skillsSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

/** mise's own installer (mise.jdx.dev): it puts the binary in ~/.local/bin. */
export const miseInstaller = 'curl -fsSL https://mise.run | sh';

type MiseObservation = {
  config: CapturedFile;
  outdated?: Record<string, { current: string | null; latest: string | null }>;
  tools: Record<string, { requested: string | null; version: string; installed: boolean }[]>;
};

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

export function renderMiseConfig(composed: Composed): string {
  const tools = Object.fromEntries(
    Object.entries(desiredTools(composed)).map(([name, t]) => [name, t.version]),
  );
  const settings = miseSettings(composed);
  const config = Object.keys(settings).length === 0 ? { tools } : { tools, settings };
  return `# Managed by handspike. Do not edit: handspike apply replaces this file.\n# Edit layers/*/mise.yaml in the handspike repository.\n\n${stringify(config)}\n`;
}

export const misePlanner: Planner = {
  provider: 'mise',
  async plan(composed, observations) {
    const current = observed<MiseObservation>(observations, 'mise');
    const changes: Change[] = [];
    const tools = desiredTools(composed);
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
        op: { kind: 'install-script', tool: 'mise', command: miseInstaller },
      });
    }
    for (const [name, { version, reason }] of Object.entries(tools)) {
      const installed = current?.tools[name]?.find((v) => v.installed);
      if (installed === undefined) {
        changes.push({
          provider: 'mise',
          action: 'install',
          item: name,
          detail: `${version}, ${reason}`,
          op: { kind: 'mise-install', tools: [name] },
        });
      } else if (version === 'latest' && current?.outdated?.[name] !== undefined) {
        const { current: from, latest } = current.outdated[name];
        changes.push({
          provider: 'mise',
          action: 'update',
          item: name,
          detail: `${from ?? '?'} → ${latest ?? 'latest'}`,
          op: { kind: 'mise-upgrade', tools: [name] },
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
    const config = renderMiseConfig(composed);
    const path = '~/.config/mise/config.toml';
    if (current?.config.exists !== true) {
      changes.push({
        provider: 'mise',
        action: 'install',
        item: path,
        detail: 'owned global config',
        file: { path, before: null, after: config },
        op: { kind: 'write-file', path, content: config, expectSha256: null },
      });
    } else if (current.config.sha256 !== sha256(config)) {
      changes.push({
        provider: 'mise',
        action: 'update',
        item: path,
        detail: 'owned global config; replaces the current file (backed up)',
        file: { path, before: current.config.content ?? '', after: config },
        op: {
          kind: 'write-file',
          path,
          content: config,
          expectSha256: current.config.sha256 ?? null,
        },
      });
    }
    return changes;
  },
};
