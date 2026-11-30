import { skillsFor } from '../agents/content.js';
import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { miseTool } from '../formulas/mise.js';
import { skillsCliSkill, skillsLatest, sourceKey } from '../formulas/skills.js';
import type { HarnessObservation } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { desiredTools, misePlanner, toolHolds } from './mise.js';
import type { MiseObservation } from './mise.js';
import { document, skillsSchema } from './schemas.js';
import { inCapturedForm, observed } from './types.js';
import type { Change, Observations, Planner } from './types.js';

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
  /** The skills `skills check -g` says have an update, or null when its output could not be read. */
  outdated?: string[] | null;
};

/** The mise tool the skills CLI is, and the id of the operation that holds it. */
const cliTool = 'npm:skills';
const cliToolId = `${miseTool.name}:${cliTool}`;

/**
 * What an operation that runs the skills CLI requires: the mise tool `npm:skills`, when the
 * layers hold it, which the mise planner plans; and the id when mise's planner finds it installed
 * and current (`toolHolds`), so no operation is planned for it. With no CLI skill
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
  const holds = toolHolds(observed<MiseObservation>(observations, 'mise'), cliTool, tool.version);
  return {
    requires: [cliToolId],
    satisfied: holds ? [cliToolId] : [],
    plannedBy: { [cliToolId]: misePlanner.provider },
  };
}

/**
 * The removal of the CLI's copy of a skill that agents/skills replaces (ADR-0023), for each
 * harness planner that installs the replacement: they all plan the same operation, and the run
 * holds it once. It clears the folders in `clearedByRemoval`, which is why a harness whose own
 * folder is one of them plans that folder after it even when it holds.
 */
export function cliSkillRemoval(
  composed: Composed,
  observations: Observations,
  skill: string,
): { op: Operation; satisfied: string[]; plannedBy: Record<string, string> } {
  const { requires, satisfied, plannedBy } = skillsCliRequirement(composed, observations);
  return {
    op: operation(skillsCliSkill, { state: 'absent', skill }, requires),
    satisfied,
    plannedBy,
  };
}

/**
 * The skills CLI agents whose harness folder lacks the skill, by each harness's own capture. A
 * folder there that handspike installed counts as lacking it: the install is then planned, and
 * the formula's probe says what is in the way. Any other folder or link of the skill's name
 * counts as the skill: the planner does not judge where a link leads.
 */
function agentsMissing(observations: Observations, skill: DesiredSkill): string[] {
  return adapters
    .filter((a) => skill.agents.includes(a.skillsAgent))
    .filter(
      (a) =>
        !(observed<HarnessObservation>(observations, `harness.${a.name}`)?.skills ?? []).some(
          (s) => s.name === skill.name && !s.managed,
        ),
    )
    .map((a) => a.skillsAgent);
}

/**
 * Refuses a plan that removes the skills CLI's copy of a skill under `--only` when a harness that
 * installs its replacement is left out: the removal takes the CLI's copy from that harness too,
 * and no planner would put the replacement in its place. Throws, naming the harness to select.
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
      if (op === undefined || op.formula !== skillsCliSkill.name) {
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
        `removing the skills CLI copy of ${replaced.join(', ')} also takes it from ${adapter.label}, which harness.${adapter.name} would give the copy from agents/skills, and --only leaves it out: add harness.${adapter.name} to --only`,
      );
    }
  }
}

export const skillsPlanner: Planner = {
  provider: 'skills',
  async plan(composed, observations, home) {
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
      } else if (
        here.source === null ||
        // Capture records the source in the `~/` form, so the declared one is compared in it.
        sourceKey(here.source) !== sourceKey(inCapturedForm(skill.source, home))
      ) {
        change(
          'update',
          `installed from ${here.source ?? 'unknown'}, declared ${sourceKey(skill.source)}`,
        );
      }
    }
    // Only an update of a declared skill is planned: `skills.latest` names the declared skills, so
    // the CLI leaves the others as they are. Which harnesses it updates is the CLI's to decide.
    const outdated = new Set(observation?.outdated);
    if (declared.some((s) => outdated.has(s.name))) {
      const skills = declared.map((s) => s.name).toSorted((a, b) => a.localeCompare(b));
      const installs = skills.map((name) => `${skillsCliSkill.name}:${name}`);
      changes.push({
        provider: 'skills',
        action: 'update',
        item: 'skills',
        detail: `newer versions upstream of ${declared
          .map((s) => s.name)
          .filter((name) => outdated.has(name))
          .toSorted((a, b) => a.localeCompare(b))
          .join(', ')} (skills check)`,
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
