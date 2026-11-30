import { compileInstructions, skillHash, skillsFor } from '../agents/content.js';
import { sha256 } from '../capture/files.js';
import { isTable } from '../capture/home.js';
import { redactValue } from '../capture/redact.js';
import { childPath } from '../executor/path.js';
import { operation } from '../formula/formula.js';
import { filesFile } from '../formulas/files.js';
import { declaredMatches, entryInputsFor, harnessEntry, leaves } from '../formulas/harness.js';
import type { EntryInputs } from '../formulas/harness.js';
import { installerTool } from '../formulas/installer.js';
import { miseTool } from '../formulas/mise.js';
import { ancestorConflict, sameValue, settingsKey, valueAt } from '../formulas/settings.js';
import { clearedByRemoval } from '../formulas/skilldirs.js';
import { skillsFolder } from '../formulas/skillfolder.js';
import { skillsCliSkill } from '../formulas/skills.js';
import type { CliSection, HarnessAdapter, HarnessObservation } from '../harness/adapter.js';
import { miseToolOperation } from './mise.js';
import { document, harnessPluginsSchema, looseRecord } from './schemas.js';
import { cliSkillRemoval, desiredCliSkills } from './skills.js';
import type { SkillsObservation } from './skills.js';
import { inCapturedForm, observed } from './types.js';
import type { Change, Planner } from './types.js';

type Json = Record<string, unknown>;
/** What a declaration holds once YAML has parsed it: the JSON values an operation carries. */
type JsonValue = EntryInputs['declared'];

/** Secret references are resolved by the Hub and delivered to the Node in a later phase (ADR-0009). */
const hasSecretReference = (value: unknown): boolean =>
  JSON.stringify(value ?? null).includes('"op://');

/**
 * A declared value redacted as capture redacts it under the name of the key it is set under: what a
 * change's detail may show, and what the capture is compared with, so a secret that holds plans
 * nothing and one that changed shows by its fingerprint (ADR-0028).
 */
function shown(name: string, value: unknown): unknown {
  return (redactValue({ [name]: value }) as Json)[name];
}

/** The operation that installs a harness's CLI, which every entry of the harness waits on. */
const installIdOf = (adapter: HarnessAdapter): string =>
  adapter.install.via === 'mise'
    ? `${miseTool.name}:${adapter.install.tool}`
    : `${installerTool.name}:${adapter.name}`;

/** What an entry waits on: the id, and whether the planner found it already true, so no operation for it is in the run. */
type Needs = { id: string; done: boolean };

/** The name of the marketplace a plugin id names: `m` for `p@m`. */
const marketplaceOf = (plugin: string): string | undefined =>
  plugin.includes('@') ? plugin.slice(plugin.lastIndexOf('@') + 1) : undefined;

/** Declared entries of one named section compared with the observed ones, each turned into harness CLI runs. */
function planSection(
  adapter: HarnessAdapter,
  section: CliSection,
  declared: Json,
  current: Json,
  provider: string,
  install: Needs,
  marketplaces: ReadonlyMap<string, Needs>,
  home: string | undefined,
): Change[] {
  const label = { marketplaces: 'marketplace', plugins: 'plugin', mcpServers: 'MCP server' }[
    section
  ];
  const changes: Change[] = [];
  for (const [key, value] of Object.entries(declared)) {
    const present = key in current;
    if (present && declaredMatches(shown(key, inCapturedForm(value, home)), current[key])) {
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
      const op = operation(settingsKey, {
        path: adapter.settingsFile,
        format: adapter.settingsFormat,
        key: [...adapter.mcpSettingsKey, key],
        value: value as JsonValue,
      });
      changes.push({
        provider,
        action,
        item: key,
        detail: present ? `${label} differs; replaced as declared` : label,
        op,
      });
      continue;
    }
    // The operation carries the CLI's arguments, built here from the declaration as written.
    const inputs = entryInputsFor(adapter, section, key, value as JsonValue);
    if ('error' in inputs) {
      changes.push({ provider, action, item: key, detail: inputs.error });
    } else if (!present || section === 'mcpServers') {
      // An MCP server that differs is replaced: the one operation removes it, then adds it as declared.
      const market = section === 'plugins' ? marketplaces.get(marketplaceOf(key) ?? '') : undefined;
      const needs = market === undefined ? [install] : [install, market];
      changes.push({
        provider,
        action,
        item: key,
        detail: present ? `${label} differs; re-added as declared` : label,
        op: operation(
          harnessEntry,
          inputs,
          needs.map((n) => n.id),
        ),
        satisfied: needs.filter((n) => n.done).map((n) => n.id),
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

/**
 * Throws when the changes set a key and one inside it in the settings file: an MCP server merged
 * as a whole and a declared setting under it. The later write would decide what the earlier meant.
 */
function refuseNestedKeys(adapter: HarnessAdapter, changes: readonly Change[]): void {
  const keys = changes.flatMap((c) => {
    const { op } = c;
    return op?.formula === settingsKey.name ? [(op.inputs as { key: string[] }).key] : [];
  });
  const nested = ancestorConflict(keys);
  if (nested !== undefined) {
    throw new Error(
      `${adapter.settingsFile} would set ${nested[0].join('.')} as a whole and ${nested[1].join('.')} inside it; declare it once`,
    );
  }
}

export function harnessPlanner(adapter: HarnessAdapter): Planner {
  const provider = `harness.${adapter.name}`;
  const prefix = `harnesses/${adapter.name}`;
  const { instructionsPath } = adapter;
  return {
    provider,
    async plan(composed, observations, home) {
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
      // Every entry waits on the install of the harness's CLI, in the run when the CLI is missing.
      const installNeeds: Needs = {
        id: installIdOf(adapter),
        done: !adapter.needsInstall(current),
      };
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
        const live = valueAt(values, path);
        const now = live.present ? live.value : undefined;
        // What capture will record for the declaration: compared, and shown in the detail.
        const recorded = shown(path.at(-1) ?? '', inCapturedForm(value, home));
        if (sameValue(now, recorded)) {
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
              ? `set to ${JSON.stringify(recorded)}`
              : `${JSON.stringify(now)} → ${JSON.stringify(recorded)}`,
          op: operation(settingsKey, {
            path: adapter.settingsFile,
            format: adapter.settingsFormat,
            key: path,
            value: value as JsonValue,
          }),
        });
      }
      for (const [key, value] of Object.entries(values)) {
        // A key the harness left empty, such as enabledPlugins after the last plugin goes, holds nothing to declare.
        const empty =
          (isTable(value) && Object.keys(value).length === 0) ||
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
            op: operation(filesFile, {
              path: instructionsPath,
              content: after,
              replaces: exists ? (current?.instructions.sha256 ?? null) : null,
            }),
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
        // first. Every harness plans the same removal, and each folder operation below requires it.
        // The removal clears the folders in `clearedByRemoval`, so a folder there is planned even
        // when it holds now; Codex's own folder is not one of them.
        const removal = skill.name in cliInstalled;
        const cleared = removal && clearedByRemoval.includes(adapter.ownSkillsDir);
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
          !cleared &&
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
      const marketplaces = planSection(
        adapter,
        'marketplaces',
        plugins.marketplaces,
        current?.marketplaces ?? {},
        provider,
        installNeeds,
        new Map(),
        home,
      );
      // A plugin waits on its marketplace when this plan adds it, and counts it done when it is there.
      const marketplaceNeeds = new Map<string, Needs>();
      for (const name of Object.keys(plugins.marketplaces)) {
        const id = `${harnessEntry.name}:${adapter.name}/marketplaces/${name}`;
        if (marketplaces.some((c) => c.op?.id === id)) {
          marketplaceNeeds.set(name, { id, done: false });
        } else if (name in (current?.marketplaces ?? {})) {
          marketplaceNeeds.set(name, { id, done: true });
        }
      }
      changes.push(
        ...marketplaces,
        ...planSection(
          adapter,
          'plugins',
          plugins.plugins,
          current?.plugins ?? {},
          provider,
          installNeeds,
          marketplaceNeeds,
          home,
        ),
        ...planSection(
          adapter,
          'mcpServers',
          mcp,
          current?.mcpServers ?? {},
          provider,
          installNeeds,
          new Map(),
          home,
        ),
      );
      refuseNestedKeys(adapter, changes);
      return changes;
    },
  };
}
