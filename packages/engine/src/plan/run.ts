import type { Operation } from '../formula/formula.js';
import { combineOperations } from '../formula/run.js';
import type { Change } from './types.js';

/**
 * The order of a run, by formula: replace update permission before any package work or failure, then files and links, so programs see their new configuration, then
 * handspike's own binary, keys in shared settings files, script steps, packages and finally scheduled jobs.
 * Formulas that share a place keep the order of their changes: the moves of kept script checks
 * come first, and the reads of script outputs run among the script steps they supply.
 */
const runOrder: readonly (readonly string[])[] = [
  ['packages.updates'],
  ['files.file'],
  ['files.link'],
  ['files.retire'],
  ['handspike.binary'],
  ['settings.key'],
  ['scripts.move', 'scripts.step', 'scripts.outputs'],
  ['packages.item'],
  ['jobs.schedule'],
];

/**
 * The run for the changes the selected planners made: their operations in `runOrder`
 * by formula, and within one place in the order of the changes. An operation whose formula is
 * not in `runOrder` is a planning error, thrown.
 *
 * `combineOperations` then joins equal operations and drops two kinds of requirement: on what a
 * change reports already true (its `satisfied`), and on an id a change names, in its `plannedBy`,
 * a planner left out of `selected`, by capture source id. None selected means every planner was, so
 * none is dropped for the second reason. Any other requirement no operation in the run meets
 * still fails. Two changes that name different planners for one id are a planning error, thrown.
 */
export function planRun(changes: readonly Change[], selected: readonly string[] = []): Operation[] {
  const ordered = changes
    .flatMap(({ op }) => (op === undefined ? [] : [op]))
    .map((op, position) => {
      const place = runOrder.findIndex((formulas) => formulas.includes(op.formula));
      if (place === -1) {
        throw new Error(`${op.formula} has no place in the order of a run`);
      }
      return { place, position, op };
    })
    .toSorted((a, b) => a.place - b.place || a.position - b.position);
  const plannerOf = new Map<string, string>();
  for (const [id, planner] of changes.flatMap((c) => Object.entries(c.plannedBy ?? {}))) {
    const named = plannerOf.get(id);
    if (named !== undefined && named !== planner) {
      throw new Error(`${id} is planned by ${named} and by ${planner}`);
    }
    plannerOf.set(id, planner);
  }
  const unselected = [...plannerOf].filter(
    ([, planner]) => selected.length > 0 && !selected.includes(planner),
  );
  return combineOperations(
    ordered.map((p) => p.op),
    new Set(changes.flatMap((c) => c.satisfied ?? [])),
    new Set(unselected.map(([id]) => id)),
  );
}
