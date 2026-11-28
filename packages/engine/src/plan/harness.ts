import { compileInstructions, skillHash, skillsFor } from '../agents/content.js';
import type { Operation } from '../apply/ops.js';
import { sha256 } from '../capture/files.js';
import { childPath } from '../executor/path.js';
import { operation } from '../formula/formula.js';
import { installerTool } from '../formulas/installer.js';
import { skillsFolder } from '../formulas/skillfolder.js';
import { skillsCliSkill } from '../formulas/skills.js';
import type {
  CliArgs,
  HarnessAdapter,
  HarnessObservation,
  HarnessSection,
} from '../harness/adapter.js';
import { stableJson } from '../state/store.js';
import { miseToolOperation } from './mise.js';
import { document, harnessPluginsSchema, looseRecord } from './schemas.js';
import { cliSkillRemoval, desiredCliSkills } from './skills.js';
import type { SkillsObservation } from './skills.js';
import { observed } from './types.js';
import type { Change, Planner } from './types.js';

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
/** Equal as data: key order does not matter, since stored state sorts its keys. */
const same = (a: unknown, b: unknown): boolean => stableJson(a ?? null) === stableJson(b ?? null);

/**
 * Every declared leaf as a dotted path, so a declared key is enforced and its siblings are left
 * alone: hq's shared-file rule, which ADR-0013 replaces (see docs/decisions/README.md).
 */
function leaves(value: unknown, prefix: string[] = []): [string[], unknown][] {
  if (isObject(value) && Object.keys(value).length > 0) {
    return Object.entries(value).flatMap(([k, v]) => leaves(v, [...prefix, k]));
  }
  return prefix.length === 0 ? [] : [[prefix, value]];
}

function at(value: unknown, path: string[]): unknown {
  return path.reduce<unknown>((v, k) => (isObject(v) ? v[k] : undefined), value);
}

/** True when every declared leaf holds its declared value; keys the harness adds itself are ignored. */
function matches(declared: unknown, current: unknown): boolean {
  if (!isObject(declared)) {
    return same(declared, current);
  }
  return leaves(declared).every(([path, value]) => same(at(current, path), value));
}

/** Secret references are resolved by the Hub and delivered to the Node in a later phase (ADR-0009). */
const hasSecretReference = (value: unknown): boolean =>
  JSON.stringify(value ?? null).includes('"op://');

const cliOp = (adapter: HarnessAdapter, args: string[]): Operation => ({
  kind: 'harness-cli',
  program: adapter.cli.program,
  launcher: adapter.install.via === 'mise' ? ['mise', 'exec', '--'] : [],
  args,
});

/** Declared entries of one named section compared with the observed ones, each turned into harness CLI runs. */
function planSection(
  adapter: HarnessAdapter,
  section: Exclude<HarnessSection, 'settings'>,
  declared: Json,
  current: Json,
  provider: string,
): Change[] {
  const label = { marketplaces: 'marketplace', plugins: 'plugin', mcpServers: 'MCP server' }[
    section
  ];
  const add = (key: string, value: unknown): CliArgs =>
    section === 'marketplaces'
      ? adapter.cli.addMarketplace(key, value)
      : section === 'plugins'
        ? adapter.cli.installPlugin(key, value)
        : adapter.cli.addMcp(key, value);
  const changes: Change[] = [];
  for (const [key, value] of Object.entries(declared)) {
    const present = key in current;
    if (present && matches(value, current[key])) {
      continue;
    }
    const action = present ? 'update' : 'install';
    if (hasSecretReference(value)) {
      changes.push({
        provider,
        action,
        item: key,
        detail: `${label} uses an op:// secret; handspike cannot deliver that secret yet`,
      });
      continue;
    }
    if (section === 'mcpServers' && adapter.mcpSettingsKey !== undefined) {
      // Replaces the whole server entry in the settings file; every other key is kept. This is
      // hq's shared-file rule, which ADR-0013 replaces (see docs/decisions/README.md).
      const op: Operation = {
        kind: 'merge-settings',
        path: adapter.settingsFile,
        format: adapter.settingsFormat,
        set: [{ key: [...adapter.mcpSettingsKey, key], value }],
      };
      changes.push({
        provider,
        action,
        item: key,
        detail: present ? `${label} differs; replaced as declared` : label,
        op,
      });
      continue;
    }
    const args = add(key, value);
    if (!Array.isArray(args)) {
      changes.push({ provider, action, item: key, detail: args.error });
    } else if (!present) {
      changes.push({ provider, action, item: key, detail: label, op: cliOp(adapter, args) });
    } else if (section === 'mcpServers') {
      // An MCP server is replaced: removed, then added as declared. Both run in order.
      changes.push({
        provider,
        action,
        item: key,
        detail: `${label} differs; re-added as declared`,
        op: cliOp(adapter, adapter.cli.removeMcp(key)),
      });
      changes.push({
        provider,
        action,
        item: key,
        detail: `${label} differs; re-added as declared`,
        op: cliOp(adapter, args),
      });
    } else {
      changes.push({
        provider,
        action,
        item: key,
        detail: `${label} differs from the declaration; change it with ${adapter.cli.program} or remove it first`,
      });
    }
  }
  for (const key of Object.keys(current)) {
    if (!(key in declared) && !adapter.isAppManaged(section, key)) {
      changes.push({ provider, action: 'unmanaged', item: key, detail: label });
    }
  }
  return changes;
}

export function harnessPlanner(adapter: HarnessAdapter): Planner {
  const provider = `harness.${adapter.name}`;
  const prefix = `harnesses/${adapter.name}`;
  const { instructionsPath } = adapter;
  return {
    provider,
    async plan(composed, observations) {
      const current = observed<HarnessObservation>(observations, provider);
      if (!composed.host.harnesses.includes(adapter.name)) {
        return current === undefined
          ? []
          : [
              {
                provider,
                action: 'unmanaged',
                item: adapter.label,
                detail: 'installed, but the host file does not list it',
              },
            ];
      }
      const changes: Change[] = [];
      if (adapter.needsInstall(current)) {
        const { install } = adapter;
        changes.push({
          provider,
          action: 'install',
          item: adapter.label,
          detail: `CLI not on PATH; installed with ${install.via === 'mise' ? `mise tool ${install.tool}` : install.command}`,
          ...(install.via === 'mise'
            ? miseToolOperation(composed, observations, install.tool)
            : { op: operation(installerTool, { tool: adapter.name }) }),
        });
      }

      // Settings: only declared leaves are enforced, merged into the shared file. This is hq's
      // shared-file rule, which ADR-0013 replaces (see docs/decisions/README.md).
      const settings = document(composed.data, `${prefix}/settings`, looseRecord);
      const values = current?.settings.values ?? {};
      for (const [path, value] of leaves(settings)) {
        const now = at(values, path);
        if (same(now, value)) {
          continue;
        }
        const item = `settings.${path.join('.')}`;
        const action = now === undefined ? 'install' : 'update';
        if (hasSecretReference(value)) {
          changes.push({
            provider,
            action,
            item,
            detail: 'uses an op:// secret; handspike cannot deliver that secret yet',
          });
          continue;
        }
        changes.push({
          provider,
          action,
          item,
          detail:
            now === undefined
              ? `set to ${JSON.stringify(value)}`
              : `${JSON.stringify(now)} → ${JSON.stringify(value)}`,
          op: {
            kind: 'merge-settings',
            path: adapter.settingsFile,
            format: adapter.settingsFormat,
            set: [{ key: path, value }],
          },
        });
      }
      for (const [key, value] of Object.entries(values)) {
        // A key the harness left empty, such as enabledPlugins after the last plugin goes, holds nothing to declare.
        const empty =
          (isObject(value) && Object.keys(value).length === 0) ||
          (Array.isArray(value) && value.length === 0);
        if (!(key in settings) && !empty && !adapter.isAppManaged('settings', key)) {
          changes.push({
            provider,
            action: 'unmanaged',
            item: `settings.${key}`,
            detail: 'set on the host, not declared',
          });
        }
      }

      // Instructions: owned when any rule in agents/rules/ applies here (ADR-0023).
      const after = compileInstructions(composed.agents, composed.host, adapter);
      if (after !== null) {
        const exists = current?.instructions.exists === true;
        if (!exists || current?.instructions.sha256 !== sha256(after)) {
          changes.push({
            provider,
            action: exists ? 'update' : 'install',
            item: instructionsPath,
            detail: 'compiled from agents/rules',
            file: {
              path: instructionsPath,
              before: exists ? (current?.instructions.content ?? '') : null,
              after,
            },
            op: {
              kind: 'write-file',
              path: instructionsPath,
              content: after,
              expectSha256: exists ? (current?.instructions.sha256 ?? null) : null,
            },
          });
        }
      } else if (current?.instructions.exists === true) {
        changes.push({
          provider,
          action: 'unmanaged',
          item: instructionsPath,
          detail: 'no rule in agents/rules applies',
        });
      }

      // Skills written in this repo: handspike copies each into the harness's own skills folder (ADR-0018, ADR-0023).
      const skills = skillsFor(composed.agents, composed.host, adapter);
      const installed = new Map((current?.skills ?? []).map((s) => [s.name, s]));
      // Codex also reads ~/.agents/skills; handspike's copy is the one in the harness's own folder.
      const owned = new Map(
        (current?.skills ?? [])
          .filter((s) => s.path.startsWith(`${adapter.ownSkillsDir}/`))
          .map((s) => [s.name, s]),
      );
      const cliInstalled = observed<SkillsObservation>(observations, 'skills')?.installed ?? {};
      for (const skill of skills) {
        // A skills CLI copy of the same name would shadow or later delete handspike's; remove it
        // first. Every harness plans the same removal, which clears every harness's folder of that
        // name, so each folder operation below requires it and is planned even when it holds now.
        const removal = skill.name in cliInstalled;
        if (removal) {
          changes.push({
            provider,
            action: 'convert',
            item: `skill ${skill.name}`,
            detail: 'installed by the skills CLI; replaced by agents/skills',
            ...cliSkillRemoval(composed, observations, skill.name),
          });
        }
        const here = owned.get(skill.name);
        // An unmarked copy is reinstalled once, so a later removal can recognize it as handspike's.
        if (
          !removal &&
          here !== undefined &&
          here.linkTo === null &&
          here.sha256 === skillHash(skill) &&
          here.managed
        ) {
          continue;
        }
        const files = Object.fromEntries(
          [...skill.files].map(([path, data]) => [path, data.toString('base64')]),
        );
        changes.push({
          provider,
          action: here === undefined ? 'install' : 'update',
          item: `skill ${skill.name}`,
          detail: 'from agents/skills',
          op: operation(
            skillsFolder,
            {
              state: 'present',
              name: skill.name,
              dir: childPath(adapter.ownSkillsDir, skill.name),
              files,
            },
            removal ? [`${skillsCliSkill.name}:${skill.name}`] : [],
          ),
        });
      }
      // Skills the skills CLI installs are planned by the skills provider; here they only need to be visible.
      const cli = desiredCliSkills(composed).filter((s) => s.agents.includes(adapter.skillsAgent));
      for (const name of installed.keys()) {
        if (skills.some((s) => s.name === name) || cli.some((s) => s.name === name)) {
          continue;
        }
        // handspike's marker means it installed this folder from agents/skills, which no longer gives it to this harness.
        if (owned.get(name)?.managed === true) {
          const dir = childPath(adapter.ownSkillsDir, name);
          changes.push({
            provider,
            action: 'remove',
            item: `skill ${name}`,
            detail: 'no longer in agents/skills for this harness',
            op: operation(skillsFolder, { state: 'absent', name, dir }),
          });
        } else {
          changes.push({
            provider,
            action: 'unmanaged',
            item: `skill ${name}`,
            detail: 'installed, not declared',
          });
        }
      }

      // Marketplaces before plugins, so a plugin's marketplace exists when it installs.
      const plugins = document(composed.data, `${prefix}/plugins`, harnessPluginsSchema);
      const mcp = document(composed.data, `${prefix}/mcp`, looseRecord);
      changes.push(
        ...planSection(
          adapter,
          'marketplaces',
          plugins.marketplaces,
          current?.marketplaces ?? {},
          provider,
        ),
        ...planSection(adapter, 'plugins', plugins.plugins, current?.plugins ?? {}, provider),
        ...planSection(adapter, 'mcpServers', mcp, current?.mcpServers ?? {}, provider),
      );
      return changes;
    },
  };
}
