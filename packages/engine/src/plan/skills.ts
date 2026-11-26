import { skillsFor } from '../agents/content.js';
import type { Operation } from '../apply/ops.js';
import type { HarnessObservation } from '../harness/adapter.js';
import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { document, skillsSchema } from './schemas.js';
import { observed } from './types.js';
import type { Change, Observations, Planner } from './types.js';

/** `https://github.com/owner/repo(.git)` and `owner/repo` name the same source, as the lock records it. */
export function sourceKey(source: string): string {
  return source
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
}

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
function repoSkillNames(composed: Composed): Set<string> {
  const listed = adapters.filter((a) => composed.host.harnesses.includes(a.name));
  return new Set(
    listed.flatMap((a) => skillsFor(composed.agents, composed.host, a).map((s) => s.name)),
  );
}

/** Removes a skill the skills CLI installed. Run through mise with the tool named, since no layer may still declare it. */
export const skillsRemove = (skill: string): Operation => ({ kind: 'skills-remove', skill });

export type SkillsObservation = {
  installed: Record<string, { source: string | null }>;
  updates?: boolean | null;
};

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

export const skillsPlanner: Planner = {
  provider: 'skills',
  async plan(composed, observations) {
    const observation = observed<SkillsObservation>(observations, 'skills');
    const current = observation?.installed ?? {};
    const changes: Change[] = [];
    const desired = desiredCliSkills(composed);
    const repoSkills = repoSkillNames(composed);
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
      const op = {
        kind: 'skills-add' as const,
        source: skill.source,
        skill: skill.name,
        agents: skill.agents,
      };
      const here = current[skill.name];
      const missing = here === undefined ? [] : agentsMissing(observations, skill);
      if (here === undefined) {
        changes.push({
          provider: 'skills',
          action: 'install',
          item: skill.name,
          detail: `from ${sourceKey(skill.source)} for ${skill.agents.join(', ')}`,
          op,
        });
      } else if (missing.length > 0) {
        changes.push({
          provider: 'skills',
          action: 'install',
          item: skill.name,
          detail: `from ${sourceKey(skill.source)} for ${missing.join(', ')}`,
          op: { ...op, agents: missing },
        });
      } else if (here.source === null || sourceKey(here.source) !== sourceKey(skill.source)) {
        changes.push({
          provider: 'skills',
          action: 'update',
          item: skill.name,
          detail: `installed from ${here.source ?? 'unknown'}, declared ${sourceKey(skill.source)}`,
          op,
        });
      }
    }
    if (observation?.updates === true && desired.length > 0) {
      changes.push({
        provider: 'skills',
        action: 'update',
        item: 'skills',
        detail: 'newer versions upstream (skills check)',
        op: { kind: 'skills-update' },
      });
    }
    const declared = new Set(desired.map((s) => s.name));
    for (const [name, entry] of Object.entries(current)) {
      // A repo skill's harnesses plan the removal of a CLI copy of the same name.
      if (!declared.has(name) && !repoSkills.has(name)) {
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
