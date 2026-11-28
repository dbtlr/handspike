import { skillsFor } from '../agents/content.js';
import { operation } from '../formula/formula.js';
import { miseTool, pinHolds } from '../formulas/mise.js';
import { skillsCliSkill, skillsLatest, sourceKey } from '../formulas/skills.js';
import type { HarnessObservation } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { desiredTools, misePlanner } from './mise.js';
import { document, skillsSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Observations, PlannedOperation, Planner } from './types.js';

export type DesiredSkill = {
  name: string;
  source: string;
  /** The skills CLI agent names to install into: the host's harnesses, or the ones the entry names. */
  agents: string[];
};

/** Skills the layers install with the skills CLI, for the harnesses this host lists. */
export function desiredCliSkills(composed: Composed): DesiredSkill[] {
  return document(composed.data, 'skills', skillsSchema).install.map((entry) => ({
    name: entry.name,
    source: entry.source,
    agents: adapters
      .filter(
        (a) =>
          composed.host.harnesses.includes(a.name) && (entry.harnesses?.includes(a.name) ?? true),
      )
      .map((a) => a.skillsAgent),
  }));
}

/** Skills in `agents/skills/` that apply to any harness this host lists. */
export function repoSkillNames(composed: Composed): Set<string> {
  const listed = adapters.filter((a) => composed.host.harnesses.includes(a.name));
  return new Set(
    listed.flatMap((a) => skillsFor(composed.agents, composed.host, a).map((s) => s.name)),
  );
}

export type SkillsObservation = {
  installed: Record<string, { source: string | null }>;
  updates?: boolean | null;
};

/** The mise tool the skills CLI is, and the id of the operation that holds it. */
const cliTool = 'npm:skills';
const cliToolId = `${miseTool.name}:${cliTool}`;

type MiseObservation = {
  outdated?: Record<string, unknown>;
  tools: Record<string, { requested: string | null; version: string; installed: boolean }[]>;
};

/**
 * What an operation that runs the skills CLI requires: the mise tool `npm:skills`, when the
 * layers hold it, which the mise planner plans; and the id when mise's planner would find it
 * installed and no operation is planned for it, as it decides in `misePlanner`. With no CLI skill
 * declared the layers do not hold the tool, and `mise exec npm:skills` reaches the CLI itself, as
 * a removal needs.
 */
export function skillsCliRequirement(
  composed: Composed,
  observations: Observations,
): { requires: string[]; satisfied: string[]; plannedBy: Record<string, string> } {
  const tool = desiredTools(composed)[cliTool];
  if (tool === undefined) {
    return { requires: [], satisfied: [], plannedBy: {} };
  }
  const mise = observed<MiseObservation>(observations, 'mise');
  const holds =
    mise?.tools[cliTool]?.some(
      (v) => v.installed && pinHolds(tool.version, { version: v.version, requested: v.requested }),
    ) === true && !(tool.version === 'latest' && mise.outdated?.[cliTool] !== undefined);
  return {
    requires: [cliToolId],
    satisfied: holds ? [cliToolId] : [],
    plannedBy: { [cliToolId]: misePlanner.provider },
  };
}

/**
 * The removal of the CLI's copy of a skill that agents/skills replaces (ADR-0023), for each
 * harness planner that installs the replacement: they all plan the same operation, and the run
 * holds it once. It clears every harness's folder of that name, which is why every such harness
 * plans its own folder after it.
 */
export function cliSkillRemoval(
  composed: Composed,
  observations: Observations,
  skill: string,
): { op: PlannedOperation; satisfied: string[]; plannedBy: Record<string, string> } {
  const { requires, satisfied, plannedBy } = skillsCliRequirement(composed, observations);
  return {
    op: operation(skillsCliSkill, { state: 'absent', skill }, requires),
    satisfied,
    plannedBy,
  };
}

/** The skills CLI agents whose harness folder lacks the skill, by each harness's own capture. */
function agentsMissing(observations: Observations, skill: DesiredSkill): string[] {
  return adapters
    .filter((a) => skill.agents.includes(a.skillsAgent))
    .filter(
      (a) =>
        !(observed<HarnessObservation>(observations, `harness.${a.name}`)?.skills ?? []).some(
          (s) => s.name === skill.name,
        ),
    )
    .map((a) => a.skillsAgent);
}

/**
 * Refuses a plan that removes the skills CLI's copy of a skill under `--only` when a harness that
 * installs its replacement is left out: the removal clears that harness's folder too, and no
 * planner would put the replacement back. Throws, naming the harness to select.
 */
export function refuseUnselectedReplacements(
  composed: Composed,
  changes: readonly Change[],
  only: readonly string[],
): void {
  if (only.length === 0) {
    return;
  }
  const removed = new Set(
    changes.flatMap(({ op }) => {
      if (op === undefined || op.kind !== undefined || op.formula !== skillsCliSkill.name) {
        return [];
      }
      const inputs = skillsCliSkill.inputs.parse(op.inputs);
      return inputs.state === 'absent' ? [inputs.skill] : [];
    }),
  );
  for (const adapter of adapters) {
    if (
      !composed.host.harnesses.includes(adapter.name) ||
      only.includes(`harness.${adapter.name}`)
    ) {
      continue;
    }
    const replaced = skillsFor(composed.agents, composed.host, adapter)
      .map((s) => s.name)
      .filter((name) => removed.has(name));
    if (replaced.length > 0) {
      throw new Error(
        `removing the skills CLI copy of ${replaced.join(', ')} also clears the folder of ${adapter.label}, which harness.${adapter.name} would fill from agents/skills, and --only leaves it out: add harness.${adapter.name} to --only`,
      );
    }
  }
}

export const skillsPlanner: Planner = {
  provider: 'skills',
  async plan(composed, observations) {
    const observation = observed<SkillsObservation>(observations, 'skills');
    const current = observation?.installed ?? {};
    const changes: Change[] = [];
    const desired = desiredCliSkills(composed);
    const repoSkills = repoSkillNames(composed);
    const { requires, satisfied, plannedBy } = skillsCliRequirement(composed, observations);
    // The skills the layers declare and no repo skill replaces, and the ids of their operations.
    const declared = desired.filter((s) => s.agents.length > 0 && !repoSkills.has(s.name));
    const planned = new Set<string>();
    for (const skill of desired) {
      if (skill.agents.length === 0) {
        continue;
      }
      if (repoSkills.has(skill.name)) {
        changes.push({
          provider: 'skills',
          action: 'install',
          item: skill.name,
          detail: 'declared in skills.yaml and written in agents/skills; keep one',
        });
        continue;
      }
      const op = operation(
        skillsCliSkill,
        { state: 'present', skill: skill.name, source: skill.source, agents: skill.agents },
        requires,
      );
      const here = current[skill.name];
      const missing = here === undefined ? [] : agentsMissing(observations, skill);
      const change = (action: 'install' | 'update', detail: string): void => {
        planned.add(op.id);
        changes.push({
          provider: 'skills',
          action,
          item: skill.name,
          detail,
          op,
          satisfied,
          plannedBy,
        });
      };
      if (here === undefined) {
        change('install', `from ${sourceKey(skill.source)} for ${skill.agents.join(', ')}`);
      } else if (missing.length > 0) {
        change('install', `from ${sourceKey(skill.source)} for ${missing.join(', ')}`);
      } else if (here.source === null || sourceKey(here.source) !== sourceKey(skill.source)) {
        change(
          'update',
          `installed from ${here.source ?? 'unknown'}, declared ${sourceKey(skill.source)}`,
        );
      }
    }
    if (observation?.updates === true && declared.length > 0) {
      const skills = declared.map((s) => s.name).toSorted((a, b) => a.localeCompare(b));
      const installs = skills.map((name) => `${skillsCliSkill.name}:${name}`);
      changes.push({
        provider: 'skills',
        action: 'update',
        item: 'skills',
        detail: 'newer versions upstream (skills check)',
        op: operation(skillsLatest, { skills }, [...requires, ...installs]),
        // An install the planner did not plan is already true.
        satisfied: [...satisfied, ...installs.filter((id) => !planned.has(id))],
        plannedBy,
      });
    }
    const declaredNames = new Set(desired.map((s) => s.name));
    for (const [name, entry] of Object.entries(current)) {
      // A repo skill's harnesses plan the removal of a CLI copy of the same name.
      if (!declaredNames.has(name) && !repoSkills.has(name)) {
        changes.push({
          provider: 'skills',
          action: 'unmanaged',
          item: name,
          detail: `installed from ${entry.source ?? 'unknown'}, not declared`,
        });
      }
    }
    return changes;
  },
};
