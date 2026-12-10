import { isDeepStrictEqual } from 'node:util';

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
  return mergeSameOperation(changes);
}

/**
 * Shows one row for an operation two planners both add under the same action and item, as the run
 * carries it out once. The identity is the run's own (`combineOperations`): the same id with equal
 * inputs. Rows that show one operation under another action or item stay apart, as a harness's
 * row for a CLI that mise also installs. The first row stays, and takes the later row's
 * `satisfied` and `plannedBy`. The same id with different inputs stays as two rows, for the run to
 * refuse.
 */
function mergeSameOperation(changes: readonly Change[]): Change[] {
  const merged: Change[] = [];
  for (const change of changes) {
    const index = merged.findIndex(
      (kept) =>
        kept.op !== undefined &&
        change.op !== undefined &&
        kept.op.id === change.op.id &&
        kept.action === change.action &&
        kept.item === change.item &&
        isDeepStrictEqual(kept.op.inputs, change.op.inputs),
    );
    const kept = merged[index];
    if (kept === undefined) {
      merged.push(change);
    } else {
      merged[index] = {
        ...kept,
        satisfied: [...new Set([...(kept.satisfied ?? []), ...(change.satisfied ?? [])])],
        plannedBy: { ...kept.plannedBy, ...change.plannedBy },
      };
    }
  }
  return merged;
}
