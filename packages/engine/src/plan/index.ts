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

/**
 * Plans the changes of every planner, or of the providers in `only` when it names any. `home` is the home folder of
 * the Node being planned for, or `undefined` when it is not known, as for a stored capture of
 * another Node: the planners then compare declarations as written, not in the `~/` form.
 */
export async function plan(
  composed: Composed,
  observations: Observations,
  only: readonly string[] | undefined,
  home: string | undefined,
): Promise<Change[]> {
  const named = only ?? [];
  const selected =
    named.length === 0 ? planners : planners.filter((p) => named.includes(p.provider));
  const changes: Change[] = [];
  for (const planner of selected) {
    changes.push(...(await planner.plan(composed, observations, home)));
  }
  refuseUnselectedReplacements(composed, changes, named);
  return changes;
}
