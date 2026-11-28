import { adapters } from '../harness/index.js';
import type { Composed } from '../layers/compose.js';
import { appsPlanner } from './apps.js';
import { brewPlanner } from './brew.js';
import { filesPlanner } from './files.js';
import { gitPlanner } from './git.js';
import { handspikePlanner } from './handspike.js';
import { harnessPlanner } from './harness.js';
import { misePlanner } from './mise.js';
import { shellPlanner } from './shell.js';
import { refuseUnselectedReplacements, skillsPlanner } from './skills.js';
import type { Change, Observations, Planner } from './types.js';
import { workspacesPlanner } from './workspaces.js';

/** One planner per provider, in the order providers capture. */
export const planners: readonly Planner[] = [
  handspikePlanner,
  shellPlanner,
  filesPlanner,
  gitPlanner,
  misePlanner,
  brewPlanner,
  appsPlanner,
  workspacesPlanner,
  skillsPlanner,
  ...adapters.map(harnessPlanner),
];

export async function plan(
  composed: Composed,
  observations: Observations,
  only: readonly string[] = [],
): Promise<Change[]> {
  const selected = only.length === 0 ? planners : planners.filter((p) => only.includes(p.provider));
  const changes: Change[] = [];
  for (const planner of selected) {
    changes.push(...(await planner.plan(composed, observations)));
  }
  refuseUnselectedReplacements(composed, changes, only);
  return changes;
}
