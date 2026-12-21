import { isDeepStrictEqual } from 'node:util';

import { operation } from '../formula/formula.js';
import type { Operation } from '../formula/formula.js';
import { filesFile, filesLink } from '../formulas/files.js';
import type { Composed } from '../layers/compose.js';
import { isMap } from '../layers/values.js';
import { filesPlanner } from './files.js';
import { jobsPlanner } from './jobs.js';
import { keysPlanner } from './keys.js';
import { packagesPlanner } from './packages.js';
import { scriptsPlanner } from './scripts.js';
import type { AgentHolds, Change, Observations, Planner } from './types.js';

/** One planner per capture source, in the order capture runs them. */
export const planners: readonly Planner[] = [
  filesPlanner,
  keysPlanner,
  scriptsPlanner,
  packagesPlanner,
  jobsPlanner,
];

/**
 * Plans the changes of every planner, or of the capture sources in `only` when it names any. `home` is the home folder of
 * the Node being planned for, or `undefined` when it is not known, as for a stored capture of
 * another Node: the planners then compare declarations as written, not in the `~/` form.
 */
export async function plan(
  composed: Composed,
  observations: Observations,
  only: readonly string[] | undefined,
  home: string | undefined,
  /** Only this pending run may use evidence from a check the Agent retired. */
  finishingRun?: string,
  discovered?: ReadonlyMap<string, string>,
  /** Whether the Node's Agent holds a formula, for a planner that can plan a change two ways. */
  holds?: AgentHolds,
): Promise<Change[]> {
  const named = only ?? [];
  const selected =
    named.length === 0 ? planners : planners.filter((p) => named.includes(p.provider));
  const changes: Change[] = [];
  for (const planner of selected) {
    changes.push(
      ...(await planner.plan(composed, observations, home, finishingRun, discovered, holds)),
    );
  }
  return mergeSameOperation(
    connectPrerequisites(
      changes,
      selected.map(({ provider }) => provider),
    ).filter((change) => !removesNothing(change)),
  );
}

/**
 * A removal that found nothing at its path, with no step in the run that may create an entry
 * there. The files planner plans it for `connectPrerequisites` to settle.
 */
function removesNothing({ op }: Change): boolean {
  return (
    op?.formula === filesFile.name &&
    isMap(op.inputs) &&
    op.inputs.state === 'absent' &&
    op.inputs.replaces === null &&
    op.inputs.mayAppear !== true
  );
}

/** The same write, accepting what a step earlier in the run creates at its path. */
function acceptingWhatAppears(op: Operation): Operation {
  if (op.formula === filesFile.name) {
    return operation(
      filesFile,
      { ...filesFile.inputs.parse(op.inputs), mayAppear: true },
      op.requires,
    );
  }
  if (op.formula === filesLink.name) {
    return operation(
      filesLink,
      { ...filesLink.inputs.parse(op.inputs), mayAppear: true },
      op.requires,
    );
  }
  return op;
}

/**
 * Settles the requirements a change has on operations another planner plans, once the planners
 * have planned: a recipe's file, link, key, step, package or job on the step, package, file, link
 * or key a reference made it wait for. An operation the plan leaves out of the run is settled, so
 * the requirement on it is already true. The exception is a file the files planner reports it
 * cannot write (`missing`, with no operation): that holds what waits for it, with the reason.
 * A requirement on a planner that is not selected stays, for `planRun` to drop. When a step the
 * change waits for is in the run, a file or link write that found nothing at its path may find
 * what that step creates there, so it replaces that too.
 */
function connectPrerequisites(changes: readonly Change[], providers: readonly string[]): Change[] {
  const inRun = new Set(changes.flatMap(({ op }) => (op === undefined ? [] : [op.id])));
  const cannotPlan = new Map(
    changes.flatMap((change) =>
      change.op === undefined && change.action === 'missing'
        ? [[`${change.provider}:${change.item}`, change.detail] as const]
        : [],
    ),
  );
  return changes.map((change) => {
    const { op, plannedBy = {} } = change;
    const judged = Object.keys(plannedBy).filter((id) => providers.includes(plannedBy[id]!));
    if (op === undefined || judged.length === 0) {
      return change;
    }
    const onSteps = judged.filter((id) => plannedBy[id] === 'scripts');
    const settled = judged.filter((id) => !inRun.has(id));
    const settledSteps = onSteps.filter((id) => !inRun.has(id));
    const foundNothing = isMap(op.inputs) && op.inputs.replaces === null;
    const connected =
      settledSteps.length < onSteps.length && foundNothing ? acceptingWhatAppears(op) : op;
    const unwritable = settled.flatMap((id) => {
      const reason = cannotPlan.get(`${plannedBy[id]}:${id.slice(id.indexOf(':') + 1)}`);
      return reason === undefined ? [] : [`${id.slice(id.indexOf(':') + 1)}: ${reason}`];
    })[0];
    return {
      ...change,
      op: connected,
      ...(settled.length ? { satisfied: [...(change.satisfied ?? []), ...settled] } : {}),
      ...(unwritable !== undefined && change.hold === undefined
        ? { hold: `blocked:waiting for ${unwritable}` }
        : {}),
    };
  });
}

/**
 * Shows one row for an operation two planners both add under the same action and item, as the run
 * carries it out once. The identity is the run's own (`combineOperations`): the same id with equal
 * inputs. Rows that show one operation under another action or item stay apart, as two
 * planners' rows that name one operation for different reasons. The first row stays, and takes
 * the later row's `satisfied` and `plannedBy`. The same id with different inputs stays as two rows, for the run to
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
